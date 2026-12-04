import {z} from "zod";
import {Autowired, Bean} from "@core/bean/BeanDecorators.ts";
import type {RedisClient} from "@core/redis/RedisClient.ts";
import {RedisKeys} from "@core/redis/RedisKeys.ts";

// Twice the hourly refresh – the usage of an app that is no longer checked disappears on its own.
const usageTtlSeconds: number = 2 * 60 * 60;

const subscriptionUsageSchema = z.object({
    usage: z.object({
        total: z.number(),
        total_cost: z.number(),
        max_total_cost: z.number(),
    }),
    level: z.enum([
        "ok",
        "warning",
        "reached",
    ]),
});

/** Last known subscription usage of an application at Twitch and how close it is to the limit. */
export type SubscriptionUsage = z.infer<typeof subscriptionUsageSchema>;

/** How close an application is to Twitch's subscription limit. */
export type SubscriptionLimitLevel = SubscriptionUsage["level"];

/** Owns twitch:apps:<clientId>:usage – the subscription usage of every app, shared by every instance. */
@Bean()
export class EventSubLimitStore {
    @Autowired()
    private redisClient!: RedisClient;

    /** Stores the usage of an app and returns the one it replaced (null if none) – one atomic step. */
    public async swap(clientId: string, usage: SubscriptionUsage): Promise<SubscriptionUsage | null> {
        return await this.redisClient.getAndSet(
            RedisKeys.twitch.appUsage(clientId),
            usage,
            usageTtlSeconds,
            subscriptionUsageSchema,
        );
    }

    /** The stored usage of several apps in one round trip; null where none is stored. */
    public async getMany(clientIds: string[]): Promise<(SubscriptionUsage | null)[]> {
        return await this.redisClient.mGet(
            clientIds.map((clientId: string): string => RedisKeys.twitch.appUsage(clientId)),
            subscriptionUsageSchema,
        );
    }

    /** Forgets the usage of an app. */
    public async remove(clientId: string): Promise<void> {
        await this.redisClient.delete(RedisKeys.twitch.appUsage(clientId));
    }
}
