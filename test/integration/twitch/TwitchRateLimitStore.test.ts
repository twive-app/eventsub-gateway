import {afterAll, afterEach, beforeAll, beforeEach, describe, expect, test} from "bun:test";
import {RedisKeys} from "@core/redis/RedisKeys.ts";
import {TwitchRateLimitStore} from "@twitch/TwitchRateLimitStore.ts";
import {TestRedis} from "../TestRedis.ts";

/** The bucket fields as Redis holds them. */
interface StoredBucket {
    tokens: number;
    updatedAt: number;
    limit: number;
}

describe.skipIf(!TestRedis.available)("TwitchRateLimitStore against Redis", (): void => {
    let redis: TestRedis;
    let store: TwitchRateLimitStore;

    beforeAll(async (): Promise<void> => {
        redis = await TestRedis.connect();
    });

    beforeEach((): void => {
        redis.reset();
        store = new TwitchRateLimitStore();
    });

    afterEach(async (): Promise<void> => await redis.clear());
    afterAll(async (): Promise<void> => await redis.close());

    /** The bucket of an app as stored. */
    async function stored(clientId: string): Promise<StoredBucket> {
        const [tokens, updatedAt, limit]: string[] = await redis.raw.send("HMGET", [
            RedisKeys.apps.rateLimit(clientId),
            "tokens",
            "updatedAt",
            "limit",
        ]) as string[];
        return {
            tokens: Number(tokens),
            updatedAt: Number(updatedAt),
            limit: Number(limit),
        };
    }

    /** Sets the bucket of an app directly – `updatedAt` from the clock of Redis. */
    async function setBucket(clientId: string, tokens: number, limit: number = 800): Promise<void> {
        const [seconds, micros]: string[] = await redis.raw.send("TIME", []) as string[];
        await redis.raw.send("HSET", [
            RedisKeys.apps.rateLimit(clientId),
            "tokens",
            String(tokens),
            "updatedAt",
            String(Number(seconds) * 1000 + Math.floor(Number(micros) / 1000)),
            "limit",
            String(limit),
        ]);
    }

    test("a new bucket is full: the first point is taken right away, the key expires after 10 minutes", async (): Promise<void> => {
        expect(await store.take("a", 1, 100, 1)).toBe(0);

        expect((await stored("a")).tokens).toBe(799);
        expect((await stored("a")).limit).toBe(800);
        expect(await redis.ttl(RedisKeys.apps.rateLimit("a"))).toBeWithin(10 * 60 * 1000 - 5000, 10 * 60 * 1000 + 1);
    });

    test("the time comes from Redis – updatedAt is its clock, not this process's", async (): Promise<void> => {
        await store.take("a", 1, 0, 1);
        const [seconds]: string[] = await redis.raw.send("TIME", []) as string[];

        expect(Math.abs((await stored("a")).updatedAt - Number(seconds) * 1000)).toBeLessThan(2000);
    });

    test("background leaves the reserve and gets the wait, interactive may take it", async (): Promise<void> => {
        await setBucket("a", 100);

        const waitMs: number = await store.take("a", 1, 100, 1);
        expect(waitMs).toBeWithin(60, 76);
        expect((await stored("a")).tokens).toBeGreaterThanOrEqual(100);

        expect(await store.take("a", 1, 0, 1)).toBe(0);
        expect((await stored("a")).tokens).toBeLessThan(100);
    });

    test("the bucket refills with the time that passed in Redis", async (): Promise<void> => {
        await setBucket("a", 0);
        await Bun.sleep(160);

        // At least two points refilled (one every 75 ms): an interactive call gets one at once.
        expect(await store.take("a", 1, 0, 1)).toBe(0);
        expect((await stored("a")).tokens).toBeGreaterThan(1);
    });

    test("two instances at once never take more than there is", async (): Promise<void> => {
        await setBucket("a", 105);

        const waits: number[] = await Promise.all(Array.from({length: 10}, (): Promise<number> =>
            new TwitchRateLimitStore().take("a", 1, 100, 1),
        ));

        expect(waits.filter((waitMs: number): boolean => waitMs === 0)).toHaveLength(5);
    });

    test("the share shrinks the bucket – a new one has share × 800 points", async (): Promise<void> => {
        await store.take("a", 1, 0, 0.5);
        expect((await stored("a")).tokens).toBe(399);
    });

    test("Ratelimit-Remaining lowers the bucket and never raises it", async (): Promise<void> => {
        await setBucket("a", 500);

        expect(await store.sync("a", {limit: 800, remaining: 300}, 1)).toBeWithin(300, 300.01);
        expect(await store.sync("a", {limit: 800, remaining: 700}, 1)).toBeWithin(300, 301);
        // Share 0.75: 200 of Twitch's points are the developer's.
        expect(await store.sync("a", {limit: 800, remaining: 250}, 0.75)).toBeWithin(50, 50.01);
    });

    test("a Ratelimit-Limit other than 800 is taken over – a smaller one shrinks the bucket", async (): Promise<void> => {
        await setBucket("a", 800);
        await store.sync("a", {limit: 1200, remaining: null}, 1);
        expect((await stored("a")).limit).toBe(1200);

        await store.sync("a", {limit: 400, remaining: null}, 1);
        expect(await stored("a")).toMatchObject({
            tokens: 400,
            limit: 400,
        });
        // Refilled at 400 a minute now: one point every 150 ms.
        await setBucket("a", 0, 400);
        expect(await store.take("a", 1, 0, 1)).toBeWithin(140, 151);
    });

    test("counts the apps below the reserve – a missing bucket is full", async (): Promise<void> => {
        await setBucket("a", 20);
        await setBucket("b", 500);

        expect(await store.countBelow(["a", "b", "c"], 100, 1)).toBe(1);
        expect(await store.countBelow(["a", "b", "c"], 0, 1)).toBe(0);
        expect(await store.countBelow([], 100, 1)).toBe(0);
    });
});
