import {afterAll, afterEach, beforeAll, beforeEach, describe, expect, test} from "bun:test";
import {RedisKeys} from "@core/redis/RedisKeys.ts";
import {EventSubLimitStore, type SubscriptionUsage} from "@twitch/eventsub/EventSubLimitStore.ts";
import {TestRedis} from "../../TestRedis.ts";

/** A usage of `cost` out of 10 with its level. */
function usageOf(cost: number, level: SubscriptionUsage["level"]): SubscriptionUsage {
    return {
        usage: {
            total: cost,
            total_cost: cost,
            max_total_cost: 10,
        },
        level,
    };
}

describe.skipIf(!TestRedis.available)("EventSubLimitStore against Redis", (): void => {
    let redis: TestRedis;
    let store: EventSubLimitStore;

    beforeAll(async (): Promise<void> => {
        redis = await TestRedis.connect();
    });

    beforeEach((): void => {
        redis.reset();
        store = new EventSubLimitStore();
    });

    afterEach(async (): Promise<void> => await redis.clear());
    afterAll(async (): Promise<void> => await redis.close());

    test("the usage expires after about 2 h, and every write renews it", async (): Promise<void> => {
        await store.swap("a", usageOf(8, "warning"));
        await redis.raw.send("PEXPIRE", [RedisKeys.twitch.appUsage("a"), "1000"]);
        await store.swap("a", usageOf(9, "warning"));

        expect(await redis.ttl(RedisKeys.twitch.appUsage("a"))).toBeWithin(2 * 3600 * 1000 - 5000, 2 * 3600 * 1000 + 1);
        expect(await redis.json<SubscriptionUsage>(RedisKeys.twitch.appUsage("a"))).toEqual(usageOf(9, "warning"));
    });

    test("of two instances writing a new level at once, exactly one sees the change", async (): Promise<void> => {
        await store.swap("a", usageOf(1, "ok"));

        const previous: (SubscriptionUsage | null)[] = await Promise.all([
            store.swap("a", usageOf(10, "reached")),
            new EventSubLimitStore().swap("a", usageOf(10, "reached")),
        ]);

        expect(previous.filter((entry: SubscriptionUsage | null): boolean => entry?.level === "ok")).toHaveLength(1);
    });

    test("getMany reads several apps in one go, remove deletes the key", async (): Promise<void> => {
        await store.swap("a", usageOf(8, "warning"));
        await store.swap("b", usageOf(1, "ok"));
        await store.remove("a");

        expect(await store.getMany(["a", "b", "c"])).toEqual([null, usageOf(1, "ok"), null]);
        expect(await redis.exists(RedisKeys.twitch.appUsage("a"))).toBe(false);
    });

    test("a stored value that isn't the schema reads as null", async (): Promise<void> => {
        await redis.raw.set(RedisKeys.twitch.appUsage("a"), "{\"level\":\"unknown\"}");

        expect(await store.getMany(["a"])).toEqual([null]);
        expect(await store.swap("a", usageOf(1, "ok"))).toBeNull();
    });
});
