import crypto from "node:crypto";
import z, {type ZodSafeParseResult, type ZodType} from "zod";
import {
    Autowired,
    Bean,
    Cron,
    instanceMessageTable,
    OnRedisReady,
    ShutdownHook,
} from "@core/bean/BeanDecorators.ts";
import {BeanManager, type BoundHandler} from "@core/bean/BeanManager.ts";
import type {InstanceStore} from "@core/instance/InstanceStore.ts";
import type {Logger} from "@core/logging/Logger.ts";
import type {ProcessManager} from "@core/process/ProcessManager.ts";

/**
 * The cluster protocol: raise it whenever a change makes Redis data or instance messages unreadable for the previous
 * version (a key, a JSON record, a Lua script, an @InstanceMessage). Instances with another protocol must not run on
 * the same Redis database – a new one refuses to start next to them, so such an update stops every instance first.
 * The data keeps the protocol it was written with (meta:protocol): on other data an instance doesn't start either –
 * such an update brings a migration, or the data starts over.
 */
export const clusterProtocol: number = 1;

// The sign of life is renewed every 5 s (the @Cron below) – an instance that stops renewing counts as gone after 15 s.
const aliveTtlMs: number = 15000;

// A message in the inbox of an instance: its type (an @InstanceMessage), the sender and the data of the type.
const instanceMessageSchema = z.object({
    type: z.string(),
    from: z.string(),
    data: z.unknown(),
});

type InstanceMessageEnvelope = z.infer<typeof instanceMessageSchema>;

/**
 * The identity of this process among the instances sharing one Redis database: a random id, a sign of life in Redis
 * that the others can check, and an inbox (Redis Pub/Sub) whose messages go to the @InstanceMessage methods. A message
 * reaches its instance at most once – Redis stays the source of every state, the inbox only saves waiting for it.
 */
@Bean()
export class InstanceManager {
    @Autowired()
    private instanceStore!: InstanceStore;

    @Autowired()
    private logger!: Logger;

    @Autowired()
    private processManager!: ProcessManager;

    public readonly instanceId: string = crypto.randomUUID();
    private readonly startedAt: number = Date.now();

    /**
     * Listens to its inbox and announces this instance once Redis is reachable – or stops the gateway if an instance
     * with another cluster protocol runs on the same database (src/core is imported first, so this listener runs
     * before the others touch any data).
     */
    @OnRedisReady()
    public async register(): Promise<void> {
        const storedProtocol: number | null = await this.storedProtocol();
        if (storedProtocol !== null && storedProtocol !== clusterProtocol) {
            this.logger.error("CLUSTER", "The data in this Redis database is from another gateway version", {
                id: this.instanceId,
                protocol: clusterProtocol,
                dataProtocol: storedProtocol,
            });
            return await this.processManager.shutdown("incompatible data", 1);
        }

        const incompatible: string[] = await this.incompatibleInstances();
        if (incompatible.length > 0) {
            this.logger.error("CLUSTER", "Another gateway version runs on this Redis database, stop it first", {
                id: this.instanceId,
                protocol: clusterProtocol,
                instances: incompatible,
            });
            return await this.processManager.shutdown("incompatible instance", 1);
        }

        try {
            await this.instanceStore.subscribe(this.instanceId, (message: string): void => {
                void this.receive(message);
            });
        } catch (error) {
            // RedisPubSubClient keeps trying – until then the sessions catch up on their heartbeats.
            this.logger.warn("CLUSTER", "Could not listen to the inbox of this instance yet", {
                id: this.instanceId,
            }, error);
        }
        await this.markAlive();
        this.logger.success("CLUSTER", "Instance registered", {
            id: this.instanceId,
        });
    }

    /** Renews the sign of life; while Redis is down it is skipped – the key comes back with the connection. */
    @Cron("*/5 * * * * *")
    public async renew(): Promise<void> {
        try {
            await this.markAlive();
        } catch (error) {
            this.logger.warnThrottled("CLUSTER", "Could not renew the sign of life of this instance", {
                id: this.instanceId,
            }, error);
        }
    }

    /** Shutdown: the others may take over at once instead of waiting for the TTL – after the gateway, before Redis. */
    @ShutdownHook(90)
    public async unregister(): Promise<void> {
        try {
            await this.instanceStore.remove(this.instanceId);
        } catch (error) {
            this.logger.warn("CLUSTER", "Could not remove the sign of life, it expires on its own", {
                id: this.instanceId,
            }, error);
        }
    }

    /** The instances among `instanceIds` that are still running – this one always is. */
    public async aliveInstances(instanceIds: string[]): Promise<Set<string>> {
        const others: string[] = [...new Set<string>(instanceIds)].filter((instanceId: string): boolean =>
            instanceId !== this.instanceId,
        );
        const alive: Set<string> = await this.instanceStore.getAlive(others);
        alive.add(this.instanceId);
        return alive;
    }

    /**
     * Instances that announced themselves but have no sign of life anymore – crashed or stopped. Their leftovers in
     * Redis (e.g. their share of the connection limits) may be cleaned up, then `forgetGone()`.
     */
    public async goneInstances(): Promise<string[]> {
        return (await this.instanceStore.getGone()).filter((instanceId: string): boolean =>
            instanceId !== this.instanceId,
        );
    }

    /** Takes gone instances out of the index – after their leftovers were cleaned up. */
    public async forgetGone(instanceIds: string[]): Promise<void> {
        await this.instanceStore.forget(instanceIds);
    }

    /**
     * Sends a message to the @InstanceMessage method of `type` on another instance – false if nobody received it (the
     * instance is gone). To this instance it is handled right away.
     */
    public async send(instanceId: string, type: string, data: unknown): Promise<boolean> {
        const envelope: InstanceMessageEnvelope = {
            type,
            from: this.instanceId,
            data,
        };
        if (instanceId === this.instanceId) {
            await this.handle(envelope);
            return true;
        }
        return await this.instanceStore.publish(instanceId, JSON.stringify(envelope));
    }

    /** A message from the inbox: parsed, then handed to its @InstanceMessage method. */
    private async receive(message: string): Promise<void> {
        let json: unknown;
        try {
            json = JSON.parse(message);
        } catch {
            json = null;
        }
        const parsed: ZodSafeParseResult<InstanceMessageEnvelope> = instanceMessageSchema.safeParse(json);
        if (!parsed.success) return this.logger.warnThrottled("CLUSTER", "Invalid message in the inbox ignored", {
            id: this.instanceId,
        });
        await this.handle(parsed.data);
    }

    /** Validates `data` with the schema of the type and runs its method; a failing one is only logged. */
    private async handle(envelope: InstanceMessageEnvelope): Promise<void> {
        const handler: BoundHandler<ZodType> | undefined = BeanManager.getHandler<ZodType>(
            instanceMessageTable,
            envelope.type,
        );
        if (!handler) return this.logger.warnThrottled("CLUSTER", "Message of an unknown type ignored", {
            id: this.instanceId,
            type: envelope.type,
            from: envelope.from,
        });

        const data: ZodSafeParseResult<unknown> = handler.meta.safeParse(envelope.data);
        if (!data.success) return this.logger.warnThrottled("CLUSTER", "Message with invalid data ignored", {
            id: this.instanceId,
            type: envelope.type,
            from: envelope.from,
        });

        try {
            await handler.call(data.data);
        } catch (error) {
            this.logger.warnThrottled("CLUSTER", "Could not handle a message", {
                id: this.instanceId,
                type: envelope.type,
                from: envelope.from,
            }, error);
        }
    }

    /**
     * The cluster protocol of the data (written by the first instance) – null if Redis can't tell (this runs only once,
     * a failure must not keep the instance from its inbox).
     */
    private async storedProtocol(): Promise<number | null> {
        try {
            return await this.instanceStore.claimProtocol(clusterProtocol);
        } catch (error) {
            this.logger.warn("CLUSTER", "Could not check the version of the data", {
                id: this.instanceId,
            }, error);
            return null;
        }
    }

    /**
     * Running instances with another cluster protocol, as "<instanceId> (protocol <n>)" – none if Redis can't tell
     * (this runs only once, a failure must not keep the instance from its inbox).
     */
    private async incompatibleInstances(): Promise<string[]> {
        let protocols: Map<string, number | null>;
        try {
            protocols = await this.instanceStore.getRunningProtocols();
        } catch (error) {
            this.logger.warn("CLUSTER", "Could not check the versions of the other instances", {
                id: this.instanceId,
            }, error);
            return [];
        }
        return [...protocols]
            .filter(([instanceId, protocol]: [string, number | null]): boolean =>
                instanceId !== this.instanceId && protocol !== clusterProtocol,
            )
            .map(([instanceId, protocol]: [string, number | null]): string =>
                `${instanceId} (protocol ${protocol ?? "unknown"})`,
            );
    }

    /** Writes the sign of life with its TTL. */
    private async markAlive(): Promise<void> {
        await this.instanceStore.markAlive({
            instanceId: this.instanceId,
            startedAt: this.startedAt,
            protocol: clusterProtocol,
        }, aliveTtlMs);
    }
}
