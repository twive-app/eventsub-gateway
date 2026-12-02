import z, {type ZodSafeParseResult} from "zod";
import {Autowired, Bean} from "@core/bean/BeanDecorators.ts";
import type {RedisClient} from "@core/redis/RedisClient.ts";
import type {RedisClientTransaction} from "@core/redis/RedisClientTransaction.ts";
import {RedisKeys} from "@core/redis/RedisKeys.ts";
import type {RedisMessageListener, RedisPubSubClient} from "@core/redis/RedisPubSubClient.ts";

/** The sign of life an instance keeps in Redis. */
export interface InstanceAlive {
    instanceId: string;
    startedAt: number;
    // The cluster protocol of its version (InstanceManager) – instances with another one must not run side by side.
    protocol: number;
}

// Only the protocol is read back – a sign of life without one comes from an incompatible version.
const aliveProtocolSchema = z.object({
    protocol: z.number().int(),
});

/**
 * Owns the instance keys in Redis: one sign of life per running instance, expiring unless it is renewed, and one
 * Pub/Sub inbox per instance.
 */
@Bean()
export class InstanceStore {
    @Autowired()
    private redisClient!: RedisClient;

    @Autowired()
    private redisPubSubClient!: RedisPubSubClient;

    /** Sends a message to the inbox of an instance; false if nobody listens there (the instance is gone). */
    public async publish(instanceId: string, message: string): Promise<boolean> {
        return await this.redisClient.publish(RedisKeys.cluster.instanceInbox(instanceId), message) > 0;
    }

    /** Listens to the inbox of an instance. */
    public async subscribe(instanceId: string, listener: RedisMessageListener): Promise<void> {
        await this.redisPubSubClient.subscribe(RedisKeys.cluster.instanceInbox(instanceId), listener);
    }

    /**
     * Writes (or renews) the sign of life of an instance – it expires after `ttlMs` unless renewed – and keeps the
     * instance in the index.
     */
    public async markAlive(alive: InstanceAlive, ttlMs: number): Promise<void> {
        await this.redisClient.transaction((multi: RedisClientTransaction): void => {
            multi.set(RedisKeys.cluster.instanceAlive(alive.instanceId), JSON.stringify(alive), {
                expiration: {
                    type: "PX",
                    value: ttlMs,
                },
            });
            multi.sAdd(RedisKeys.cluster.instancesIndex(), alive.instanceId);
        });
    }

    /**
     * Deletes the sign of life of an instance (shutdown) – it stays in the index until its leftovers are cleaned up
     * (see `getGone`).
     */
    public async remove(instanceId: string): Promise<void> {
        await this.redisClient.transaction((multi: RedisClientTransaction): void => {
            multi.del(RedisKeys.cluster.instanceAlive(instanceId));
        });
    }

    /** Instances in the index without a sign of life. */
    public async getGone(): Promise<string[]> {
        const instanceIds: string[] = await this.redisClient.getSetMembers(RedisKeys.cluster.instancesIndex());
        const alive: Set<string> = await this.getAlive(instanceIds);
        return instanceIds.filter((instanceId: string): boolean => !alive.has(instanceId));
    }

    /**
     * The cluster protocol of every running instance in the index, by instance id – null if its sign of life has
     * none (written by an incompatible version).
     */
    public async getRunningProtocols(): Promise<Map<string, number | null>> {
        const instanceIds: string[] = await this.redisClient.getSetMembers(RedisKeys.cluster.instancesIndex());
        const values: unknown[] = await this.redisClient.mGet(
            instanceIds.map((instanceId: string): string => RedisKeys.cluster.instanceAlive(instanceId)),
            z.unknown(),
        );

        const protocols: Map<string, number | null> = new Map<string, number | null>();
        instanceIds.forEach((instanceId: string, index: number): void => {
            // null = no sign of life – the instance is gone.
            if (values[index] === null) return;

            const parsed: ZodSafeParseResult<{protocol: number}> = aliveProtocolSchema.safeParse(values[index]);
            protocols.set(instanceId, parsed.success ? parsed.data.protocol : null);
        });
        return protocols;
    }

    /** Takes gone instances out of the index once their leftovers are cleaned up. */
    public async forget(instanceIds: string[]): Promise<void> {
        await this.redisClient.removeFromSet(RedisKeys.cluster.instancesIndex(), ...instanceIds);
    }

    /** The instances among `instanceIds` whose sign of life still exists, in one round trip. */
    public async getAlive(instanceIds: string[]): Promise<Set<string>> {
        if (instanceIds.length === 0) return new Set<string>();

        const replies: unknown[] = await this.redisClient.pipeline((multi: RedisClientTransaction): void => {
            for (const instanceId of instanceIds) multi.exists(RedisKeys.cluster.instanceAlive(instanceId));
        });
        return new Set<string>(instanceIds.filter((_instanceId: string, index: number): boolean =>
            Number(replies[index]) > 0,
        ));
    }
}
