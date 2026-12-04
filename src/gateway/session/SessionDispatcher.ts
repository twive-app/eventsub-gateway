import z from "zod";
import {Autowired, Bean, InstanceMessage} from "@core/bean/BeanDecorators.ts";
import type {InstanceManager} from "@core/instance/InstanceManager.ts";
import type {Logger} from "@core/logging/Logger.ts";
import type {MetricsRegistry} from "@core/metrics/MetricsRegistry.ts";
import {GatewayProtocol, type GatewayPayload} from "@gateway/GatewayProtocol.ts";
import type {ConnectionRegistry, LocalConnection} from "@gateway/connection/ConnectionRegistry.ts";
import type {DispatchTarget, SessionStore} from "@gateway/session/SessionStore.ts";

// The message with the events for the sockets of another instance: one per event and instance.
const dispatchMessage: string = "dispatch";
const relayedDispatchSchema = z.object({
    clientId: z.string(),
    eventName: z.string(),
    dataJson: z.string(),
    targets: z.array(z.object({
        sessionId: z.string(),
        connectionId: z.string(),
        sequence: z.number().nullable(),
    })),
});

/** Data of "dispatch": an event, already serialized, and the sessions on the receiving instance it is for. */
type RelayedDispatch = z.infer<typeof relayedDispatchSchema>;

/** A target of a relayed event. */
type RelayedTarget = RelayedDispatch["targets"][number];

/**
 * Sends events to the sessions of an app – exactly once and in order per connection. A session whose socket is on
 * another instance gets the event through that instance's inbox; a lost message is caught up on the next heartbeat.
 */
@Bean()
export class SessionDispatcher {
    @Autowired()
    private logger!: Logger;

    @Autowired()
    private metricsRegistry!: MetricsRegistry;

    @Autowired()
    private sessionStore!: SessionStore;

    @Autowired()
    private connectionRegistry!: ConnectionRegistry;

    @Autowired()
    private instanceManager!: InstanceManager;

    /**
     * Dispatches an event to every session of an app whose event filter and shard want it; sessions without a live
     * connection only buffer it. `routingUserId` is the user id of the channel the event belongs to – it picks the
     * shard (`GatewayProtocol.shardOf`); null for an event of no channel, which goes to shard 0.
     */
    public dispatch(appClientId: string, eventName: string, data: unknown, routingUserId: string | null): void {
        // Serialized once – each connection only gets its own sequence number spliced in.
        const dataJson: string = JSON.stringify(data ?? null);
        // Event names come from Twitch's subscription types and the gateway itself – a fixed set.
        this.metricsRegistry.increment("events_dispatched", "Events dispatched to the sessions of an application, by event", {
            event: eventName,
        });

        this.sessionStore.dispatch(
            appClientId,
            eventName,
            dataJson,
            routingUserId,
        ).then((targets: DispatchTarget[]): void => {
            // No session, or none whose filter or shard wants it – e.g. a shard that isn't connected.
            if (targets.length === 0) this.metricsRegistry.increment("events_unrouted", "Events of an application that no session received (no session, or none whose event filter or shard matches), by event", {
                event: eventName,
            });

            let live: number = 0;
            // Instance id → the targets whose socket is there.
            const remote: Map<string, RelayedTarget[]> = new Map<string, RelayedTarget[]>();
            for (const target of targets) {
                if (this.deliverLocal(appClientId, eventName, dataJson, target)) {
                    live++;
                    continue;
                }
                // A detached session (waiting for RESUME) gets the event from the replay buffer later.
                if (!target.connectionId
                    || !target.instanceId
                    || target.instanceId === this.instanceManager.instanceId
                ) continue;

                const relayed: RelayedTarget[] = remote.get(target.instanceId) ?? [];
                relayed.push({
                    sessionId: target.sessionId,
                    connectionId: target.connectionId,
                    sequence: target.sequence,
                });
                remote.set(target.instanceId, relayed);
            }
            for (const [instanceId, relayed] of remote) {
                this.relay(instanceId, {
                    clientId: appClientId,
                    eventName,
                    dataJson,
                    targets: relayed,
                });
            }

            if (targets.length > 0) this.logger.debug("DISPATCH", eventName, {
                app: appClientId,
                sessions: targets.length,
                live,
                instances: remote.size,
            });
        }).catch((error: unknown): void => {
            this.logger.warnThrottled("DISPATCH", "Could not dispatch an event", {
                app: appClientId,
                event: eventName,
            }, error);
        });
    }

    /** Events another instance dispatched to sessions whose socket is on this one. */
    @InstanceMessage(dispatchMessage, relayedDispatchSchema)
    public deliverRelayed(relayed: RelayedDispatch): void {
        for (const target of relayed.targets) {
            this.deliverLocal(relayed.clientId, relayed.eventName, relayed.dataJson, target);
        }
    }

    /**
     * After READY/RESUMED: sends what the session buffered beyond the connection's sequence. An event dispatched while
     * IDENTIFY/RESUME ran reached the session in Redis, but not this connection – without this it would wait for the
     * next event. Queued like a delivery, so nothing overtakes it and nothing is sent twice.
     */
    public catchUp(connection: LocalConnection): void {
        const {clientId, sessionId}: LocalConnection = connection;
        if (!clientId || !sessionId) return;

        connection.pendingDeliveries++;
        connection.delivery = connection.delivery.then(async (): Promise<void> => {
            const latest: number | null = await this.sessionStore.getSequence(clientId, sessionId);
            if (latest === null || latest <= connection.sequence || connection.sessionId !== sessionId) return;

            const missed: GatewayPayload[] = await this.sessionStore.getBuffered(
                clientId,
                sessionId,
                connection.sequence,
                latest + 1,
            );
            if (connection.sessionId !== sessionId) return;
            for (const buffered of missed) this.sendSequenced(connection, buffered.s ?? 0, buffered);
        }).catch((error: unknown): void => {
            this.logger.warnThrottled("DISPATCH", "Could not catch up a session", {
                conn: connection.connectionId,
                session: sessionId,
            }, error);
        }).finally((): void => {
            connection.pendingDeliveries--;
        });
    }

    /** Delivers to the target's socket if this instance has it; false if not. */
    private deliverLocal(
        clientId: string,
        eventName: string,
        dataJson: string,
        target: RelayedTarget,
    ): boolean {
        const connection: LocalConnection | undefined = this.connectionRegistry.get(target.connectionId);
        if (!connection) return false;

        this.deliver(
            connection,
            clientId,
            target.sessionId,
            target.sequence,
            GatewayProtocol.serializeDispatch(eventName, dataJson, target.sequence),
        );
        return true;
    }

    /** Hands events to another instance – a lost message is caught up from the buffer on the next heartbeat. */
    private relay(instanceId: string, relayed: RelayedDispatch): void {
        this.instanceManager.send(instanceId, dispatchMessage, relayed).catch((error: unknown): void => {
            this.logger.warnThrottled("DISPATCH", "Could not hand an event to another instance", {
                app: relayed.clientId,
                event: relayed.eventName,
                instance: instanceId,
            }, error);
        });
    }

    /** Sends one frame to a connection, queued per connection so sequenced events never overtake each other. */
    private deliver(
        connection: LocalConnection,
        clientId: string,
        sessionId: string,
        sequence: number | null,
        frame: string,
    ): void {
        if (sequence === null) {
            if (connection.sessionId === sessionId) this.connectionRegistry.send(connection, frame);
            return;
        }

        // The usual case – the next number and nothing queued: send right away, without a promise per event.
        if (connection.pendingDeliveries === 0
            && connection.sessionId === sessionId
            && sequence === connection.sequence + 1
        ) {
            this.sendSequenced(connection, sequence, frame);
            return;
        }

        connection.pendingDeliveries++;
        connection.delivery = connection.delivery.then(async (): Promise<void> => {
            // The session moved on (RESUME elsewhere) or this event was already sent (e.g. with the replay).
            if (connection.sessionId !== sessionId || sequence <= connection.sequence) return;

            // A gap: an event was dispatched while a RESUME attached the session – fill it from the buffer first.
            if (sequence > connection.sequence + 1) {
                const missed: GatewayPayload[] = await this.sessionStore.getBuffered(
                    clientId,
                    sessionId,
                    connection.sequence,
                    sequence,
                );
                if (connection.sessionId !== sessionId) return;
                for (const buffered of missed) this.sendSequenced(connection, buffered.s ?? 0, buffered);
            }

            this.sendSequenced(connection, sequence, frame);
        }).catch((error: unknown): void => {
            this.logger.warnThrottled("DISPATCH", "Could not deliver an event", {
                conn: connection.connectionId,
                session: sessionId,
            }, error);
        }).finally((): void => {
            connection.pendingDeliveries--;
        });
    }

    /** Sends a sequenced frame if it is newer than the last one, and remembers it's number. */
    private sendSequenced(connection: LocalConnection, sequence: number, frame: GatewayPayload | string): void {
        if (sequence > connection.sequence
            && this.connectionRegistry.send(connection, frame)
        ) connection.sequence = sequence;
    }
}
