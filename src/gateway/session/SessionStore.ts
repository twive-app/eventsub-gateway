import crypto from "node:crypto";
import z from "zod";
import {Autowired, Bean, Cron, OnRedisReady} from "@core/bean/BeanDecorators.ts";
import type {ConfigManager, ConfigValues} from "@core/config/ConfigManager.ts";
import type {InstanceManager} from "@core/instance/InstanceManager.ts";
import type {LockService} from "@core/lock/LockService.ts";
import type {Logger} from "@core/logging/Logger.ts";
import type {RedisClient} from "@core/redis/RedisClient.ts";
import type {RedisClientTransaction} from "@core/redis/RedisClientTransaction.ts";
import {RedisKeys} from "@core/redis/RedisKeys.ts";
import {GatewayProtocol, type GatewayPayload, type GatewayShard} from "@gateway/GatewayProtocol.ts";
import type {ConnectionRef, ConnectionStore, PendingConnection} from "@gateway/connection/ConnectionStore.ts";
import {SessionStoreScripts} from "@gateway/session/SessionStoreScripts.ts";
import type {AppStore} from "@twitch/app/AppStore.ts";

const gatewaySessionSchema = z.object({
    sessionId: z.string(),
    clientId: z.string(),
    events: z.array(z.string()).nullable(),
    createdAt: z.number(),
    connectionId: z.string().nullable(),
    // Null for sessions created before instances had ids.
    instanceId: z.string().nullable().default(null),
    // An object, not [id, count]: the Lua scripts may rewrite the record and must not touch arrays.
    shard: z.object({
        id: z.number().int(),
        count: z.number().int(),
    }).nullable().default(null),
});

/**
 * A session: its app, event filter, shard (null = every channel) and the connection it is attached to (null = waiting
 * for RESUME) – on the instance `instanceId` (only meaningful while attached).
 */
export interface GatewaySessionData {
    sessionId: string;
    clientId: string;
    events: string[] | null;
    createdAt: number;
    connectionId: string | null;
    instanceId: string | null;
    shard: GatewayShard | null;
}

/** Session counts for /health. */
export interface GatewayStats {
    sessions: number;
    applications: number;
}

/**
 * A session an event was dispatched to: its connection ("" if detached), the instance that has the connection's socket
 * (null if unknown) and the sequence number.
 */
export interface DispatchTarget {
    sessionId: string;
    connectionId: string;
    instanceId: string | null;
    sequence: number | null;
}

/** Result of attaching a session on RESUME: the replay buffer and the connection (and its instance) that held it. */
export interface AttachedSession {
    buffer: GatewayPayload[];
    previousConnectionId: string | null;
    previousInstanceId: string | null;
}

// The lock of a detach run stays a few seconds – instances whose clocks differ a little don't run it twice.
const detachLockHoldMs: number = 5000;

const sequenceSchema = z.number().int().min(0);
const payloadSchema = z.object({
    op: z.number(),
    d: z.unknown(),
    s: z.number().nullable(),
    t: z.string().nullable(),
});

/** Owns the session keys in Redis: sessions, sequence numbers, replay buffers and the session index. */
@Bean()
export class SessionStore {
    @Autowired()
    private configManager!: ConfigManager;

    @Autowired()
    private redisClient!: RedisClient;

    @Autowired()
    private connectionStore!: ConnectionStore;

    @Autowired()
    private appStore!: AppStore;

    @Autowired()
    private instanceManager!: InstanceManager;

    @Autowired()
    private lockService!: LockService;

    @Autowired()
    private logger!: Logger;

    /** TTL of an attached session: the resume timeout plus two heartbeat intervals, renewed by every heartbeat. */
    public static attachedTtlMs(gateway: ConfigValues["gateway"]): number {
        return gateway.resumeTimeout + gateway.heartbeatInterval * 2;
    }

    /** Events after seq, or null if the buffer doesn't reach back that far (a gap means RESUME can't work). */
    public static getReplay(buffer: GatewayPayload[], seq: number, sequence: number): GatewayPayload[] | null {
        const missed: GatewayPayload[] = buffer.filter((payload: GatewayPayload): boolean => (payload.s ?? 0) > seq);
        if (missed.length === 0) return seq >= sequence ? [] : null;
        return missed[0].s === seq + 1 ? missed : null;
    }

    /**
     * The connections of the previous process are gone: their sessions become resumable once Redis is reachable. The
     * sessions of other running instances stay attached.
     */
    @OnRedisReady()
    public async detachPreviousRun(): Promise<void> {
        await this.detachDeadInstances();
    }

    /**
     * Every 15 s, on one instance: the sessions of an instance that crashed become resumable within seconds instead of
     * expiring with their TTL. While Redis is down the run is skipped.
     */
    @Cron("*/15 * * * * *")
    public async detachDeadInstances(): Promise<void> {
        try {
            await this.lockService.tryRun(["job", "session-detach"], (): Promise<void> =>
                this.detachOrphanedSessions(), detachLockHoldMs,
            );
        } catch (error) {
            this.logger.warnThrottled(
                "SESSION",
                "Could not detach the sessions of instances that are gone",
                undefined,
                error,
            );
        }
    }

    /** Buffered events between two sequence numbers – fills a gap when a dispatch overtook a RESUME. */
    public async getBuffered(
        clientId: string,
        sessionId: string,
        after: number,
        before: number,
    ): Promise<GatewayPayload[]> {
        const [raw]: unknown[] = await this.redisClient.pipeline((multi: RedisClientTransaction): void => {
            multi.lRange(RedisKeys.apps.sessionBuffer(clientId, sessionId), 0, -1);
        });
        return this.parseBuffer(raw).filter((payload: GatewayPayload): boolean =>
            (payload.s ?? 0) > after && (payload.s ?? 0) < before,
        );
    }

    /** Creates a session for an identified connection (READY). */
    public async create(
        clientId: string,
        events: Set<string> | null,
        pending: PendingConnection,
        shard: GatewayShard | null = null,
    ): Promise<GatewaySessionData> {
        const session: GatewaySessionData = {
            sessionId: crypto.randomUUID(),
            clientId,
            events: events ? [...events] : null,
            createdAt: Date.now(),
            connectionId: pending.connectionId,
            // IDENTIFY runs on the instance that has the socket.
            instanceId: this.instanceManager.instanceId,
            shard,
        };
        const ttl: number = this.attachedTtlMs();

        await this.redisClient.transaction((multi: RedisClientTransaction): void => {
            multi.set(RedisKeys.apps.session(clientId, session.sessionId), JSON.stringify(session), {
                expiration: {
                    type: "PX",
                    value: ttl,
                },
            });
            multi.set(RedisKeys.apps.sessionSeq(clientId, session.sessionId), "0", {
                expiration: {
                    type: "PX",
                    value: ttl,
                },
            });
            multi.sAdd(RedisKeys.apps.sessions(clientId), session.sessionId);
            this.connectionStore.addPromotion(multi, pending, clientId, session.sessionId);
        });

        return session;
    }

    /** Last sequence number of a session, or null if it doesn't exist. */
    public async getSequence(clientId: string, sessionId: string): Promise<number | null> {
        return await this.redisClient.get(RedisKeys.apps.sessionSeq(clientId, sessionId), sequenceSchema);
    }

    /** Attaches a session to a resuming connection and returns its replay buffer. */
    public async attach(
        clientId: string,
        sessionId: string,
        pending: PendingConnection,
    ): Promise<AttachedSession | null> {
        let previousConnectionId: string | null = null;
        let previousInstanceId: string | null = null;
        const attached: GatewaySessionData | null = await this.redisClient.updateJson(
            RedisKeys.apps.session(clientId, sessionId),
            gatewaySessionSchema,
            (session: GatewaySessionData): GatewaySessionData => {
                previousConnectionId = session.connectionId;
                previousInstanceId = session.instanceId;
                return {
                    ...session,
                    connectionId: pending.connectionId,
                    instanceId: this.instanceManager.instanceId,
                };
            },
        );
        if (!attached) return null;

        // Back to the TTL of an attached session.
        const ttl: number = this.attachedTtlMs();
        const replies: unknown[] = await this.redisClient.transaction((multi: RedisClientTransaction): void => {
            multi.lRange(RedisKeys.apps.sessionBuffer(clientId, sessionId), 0, -1);
            for (const key of this.sessionKeys(clientId, sessionId)) multi.pExpire(key, ttl);
            this.connectionStore.addPromotion(multi, pending, clientId, sessionId);
        });

        return {
            buffer: this.parseBuffer(replies[0]),
            previousConnectionId,
            previousInstanceId,
        };
    }

    /** RESUME failed after attaching: delete the session, the connection is pending again. */
    public async abandonResume(clientId: string, sessionId: string, pending: PendingConnection): Promise<void> {
        await this.redisClient.transaction((multi: RedisClientTransaction): void => {
            this.addDestroy(multi, clientId, sessionId);
            this.connectionStore.addDemotion(multi, pending, clientId);
        });
    }

    /**
     * A connection ended: deletes its keys, then ends its session (a session-ending close code, or a client that left
     * during IDENTIFY) or lets it wait for RESUME. The one place that decides what happens to a session on close.
     */
    public async endConnection(ref: ConnectionRef, endSession: boolean): Promise<void> {
        await this.connectionStore.remove(ref);
        if (!ref.clientId || !ref.sessionId) return;

        if (endSession) await this.destroyOwned(ref.clientId, ref.sessionId, ref.connectionId);
        else await this.detach(ref.clientId, ref.sessionId, ref.connectionId);
    }

    /** Shutdown: every session waits for RESUME after the restart, the keys of the connections are deleted. */
    public async endConnections(refs: ConnectionRef[]): Promise<void> {
        if (refs.length === 0) return;
        await Promise.all(refs.map(async (ref: ConnectionRef): Promise<void> => {
            if (ref.clientId && ref.sessionId) await this.detach(ref.clientId, ref.sessionId, ref.connectionId);
        }));
        await this.connectionStore.removeAll(refs);
    }

    /** The connection closed: the session waits for RESUME for the resume timeout (0 = delete it right away). */
    public async detach(clientId: string, sessionId: string, connectionId: string): Promise<void> {
        const resumeTimeout: number = this.configManager.get().gateway.resumeTimeout;
        if (resumeTimeout <= 0) return await this.destroyOwned(clientId, sessionId, connectionId);

        await this.redisClient.evalScript(SessionStoreScripts.detach, this.sessionKeys(clientId, sessionId), [
            connectionId,
            String(resumeTimeout),
        ]);
    }

    /** Ends a session if it still belongs to that connection (close with a session-ending code). */
    public async destroyOwned(clientId: string, sessionId: string, connectionId: string): Promise<void> {
        await this.redisClient.evalScript(
            SessionStoreScripts.destroyOwned,
            [...this.sessionKeys(clientId, sessionId), RedisKeys.apps.sessions(clientId)],
            [connectionId, sessionId],
        );
    }

    /** Deletes a session unconditionally. */
    public async destroy(clientId: string, sessionId: string): Promise<void> {
        await this.redisClient.transaction((multi: RedisClientTransaction): void =>
            this.addDestroy(multi, clientId, sessionId),
        );
    }

    /**
     * Dispatches an event (data already serialized as JSON) to every session of an app whose event filter and shard
     * want it – the shard by the user id of the event's channel (null = no channel, shard 0); returns the connections
     * to send it to.
     */
    public async dispatch(
        clientId: string,
        eventName: string,
        dataJson: string,
        routingUserId: string | null = null,
    ): Promise<DispatchTarget[]> {
        const sessionIds: string[] = await this.getSessionIds(clientId);
        if (sessionIds.length === 0) return [];

        // READY and RESUMED have no sequence number and are never buffered.
        const sequenced: boolean = !GatewayProtocol.lifecycleEvents.has(eventName);
        const keys: string[] = [RedisKeys.apps.sessions(clientId)];
        for (const sessionId of sessionIds) keys.push(...this.sessionKeys(clientId, sessionId));

        const reply: unknown = await this.redisClient.evalScript(SessionStoreScripts.dispatch, keys, [
            eventName,
            dataJson,
            sequenced ? "1" : "0",
            String(this.configManager.get().gateway.replayBufferSize),
            // Only digits reach the script – anything else counts as no channel.
            routingUserId !== null && /^\d{1,20}$/.test(routingUserId) ? routingUserId : "",
            ...sessionIds,
        ]);

        const results: unknown[] = Array.isArray(reply) ? reply : [];
        const targets: DispatchTarget[] = [];
        for (let i: number = 0; i + 3 < results.length; i += 4) {
            targets.push({
                sessionId: String(results[i]),
                connectionId: String(results[i + 1]),
                instanceId: results[i + 2] ? String(results[i + 2]) : null,
                sequence: sequenced ? Number(results[i + 3]) : null,
            });
        }
        return targets;
    }

    /** Whether the app has a session (connected or still resumable); drops expired ids from the index. */
    public async hasSessions(clientId: string): Promise<boolean> {
        const sessionIds: string[] = await this.getSessionIds(clientId);
        if (sessionIds.length === 0) return false;

        const sessions: (GatewaySessionData | null)[] = await this.getSessions(clientId, sessionIds);
        const expired: string[] = sessionIds.filter((_sessionId: string, index: number): boolean =>
            sessions[index] === null,
        );
        if (expired.length > 0) await this.removeFromIndex(clientId, ...expired);

        return expired.length < sessionIds.length;
    }

    /** Number of sessions and of applications with at least one session. */
    public async getStats(clientIds: string[]): Promise<GatewayStats> {
        const counts: unknown[] = await this.redisClient.pipeline((multi: RedisClientTransaction): void => {
            for (const clientId of clientIds) multi.sCard(RedisKeys.apps.sessions(clientId));
        });

        const sessionCounts: number[] = counts.map((count: unknown): number => Number(count));
        return {
            sessions: sessionCounts.reduce((sum: number, count: number): number => sum + count, 0),
            applications: sessionCounts.filter((count: number): boolean => count > 0).length,
        };
    }

    /** Ids in the session index of an app. */
    private async getSessionIds(clientId: string): Promise<string[]> {
        return await this.redisClient.getSetMembers(RedisKeys.apps.sessions(clientId));
    }

    /** Several sessions in one round trip; missing ones are null. */
    private async getSessions(clientId: string, sessionIds: string[]): Promise<(GatewaySessionData | null)[]> {
        return await this.redisClient.mGet(sessionIds.map((sessionId: string): string =>
            RedisKeys.apps.session(clientId, sessionId)),
            gatewaySessionSchema,
        );
    }

    /** Removes ids from the session index of an app. */
    private async removeFromIndex(clientId: string, ...sessionIds: string[]): Promise<void> {
        await this.redisClient.removeFromSet(RedisKeys.apps.sessions(clientId), ...sessionIds);
    }

    /** Attached TTL with the current configuration. */
    private attachedTtlMs(): number {
        return SessionStore.attachedTtlMs(this.configManager.get().gateway);
    }

    /** Parses the raw replay buffer; invalid entries are skipped. */
    private parseBuffer(raw: unknown): GatewayPayload[] {
        return (Array.isArray(raw) ? raw as unknown[] : [])
            .map((entry: unknown): GatewayPayload | null =>
                this.redisClient.parse(entry, payloadSchema) as GatewayPayload | null,
            )
            .filter((payload: GatewayPayload | null): payload is GatewayPayload => payload !== null);
    }

    /**
     * Detaches every session still attached to a connection whose instance is gone – no connection record, an
     * instance without a sign of life, or a record from before instances had ids – and drops expired ids.
     */
    private async detachOrphanedSessions(): Promise<void> {
        const clientIds: string[] = await this.appStore.getClientIds();
        let detached: number = 0;

        for (const clientId of clientIds) {
            const sessionIds: string[] = await this.getSessionIds(clientId);
            const sessions: (GatewaySessionData | null)[] = await this.getSessions(clientId, sessionIds);

            const expired: string[] = sessionIds.filter((_sessionId: string, index: number): boolean =>
                sessions[index] === null,
            );
            await this.removeFromIndex(clientId, ...expired);

            const attached: GatewaySessionData[] = sessions.filter((session: GatewaySessionData | null):
                session is GatewaySessionData => Boolean(session?.connectionId),
            );
            if (attached.length === 0) continue;

            const connectionIds: string[] = attached.map((session: GatewaySessionData): string =>
                String(session.connectionId),
            );
            const instanceIds: (string | null)[] = await this.connectionStore.getInstanceIds(clientId, connectionIds);
            const alive: Set<string> = await this.instanceManager.aliveInstances(
                instanceIds.filter((instanceId: string | null): instanceId is string => instanceId !== null),
            );

            for (const [index, session] of attached.entries()) {
                const instanceId: string | null = instanceIds[index];
                if (instanceId !== null && alive.has(instanceId)) continue;

                // Owner-guarded: a session resumed elsewhere meanwhile stays attached.
                await this.detach(clientId, session.sessionId, connectionIds[index]);
                detached++;
            }
        }

        if (detached > 0) this.logger.success("SESSION", "Sessions of instances that are gone detached, clients can RESUME", {
            count: detached,
        });
    }

    /** Adds the deletion of a session and its index entry to a transaction. */
    private addDestroy(multi: RedisClientTransaction, clientId: string, sessionId: string): void {
        multi.del(this.sessionKeys(clientId, sessionId));
        multi.sRem(RedisKeys.apps.sessions(clientId), sessionId);
    }

    /** The three keys of a session: record, sequence number, replay buffer. */
    private sessionKeys(clientId: string, sessionId: string): string[] {
        return [
            RedisKeys.apps.session(clientId, sessionId),
            RedisKeys.apps.sessionSeq(clientId, sessionId),
            RedisKeys.apps.sessionBuffer(clientId, sessionId),
        ];
    }
}
