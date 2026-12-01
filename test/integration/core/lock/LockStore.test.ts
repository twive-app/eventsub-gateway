import {afterAll, afterEach, beforeAll, beforeEach, describe, expect, test} from "bun:test";
import {LockStore} from "@core/lock/LockStore.ts";
import {RedisKeys} from "@core/redis/RedisKeys.ts";
import {TestRedis} from "../../TestRedis.ts";

const name: string[] = ["apps", "abc", "setup"];

describe.skipIf(!TestRedis.available)("LockStore against Redis", (): void => {
    let redis: TestRedis;
    let locks: LockStore;

    beforeAll(async (): Promise<void> => {
        redis = await TestRedis.connect();
    });

    beforeEach((): void => {
        redis.reset();
        locks = new LockStore();
    });

    afterEach(async (): Promise<void> => await redis.clear());
    afterAll(async (): Promise<void> => await redis.close());

    test("a lock is exclusive: only one token gets it, with the TTL", async (): Promise<void> => {
        expect(await locks.acquire(name, "a", 30000)).toBe(true);
        expect(await locks.acquire(name, "b", 30000)).toBe(false);

        expect(await redis.raw.get(RedisKeys.cluster.lock(name))).toBe("a");
        const ttl: number = await redis.ttl(RedisKeys.cluster.lock(name));
        expect(ttl).toBeGreaterThan(29000);
        expect(ttl).toBeLessThanOrEqual(30000);
    });

    test("different names are different locks", async (): Promise<void> => {
        expect(await locks.acquire(name, "a", 30000)).toBe(true);
        expect(await locks.acquire(["apps", "abc", "reconcile"], "b", 30000)).toBe(true);
    });

    test("only the holder frees the lock", async (): Promise<void> => {
        await locks.acquire(name, "a", 30000);

        expect(await locks.release(name, "b")).toBe(false);
        expect(await redis.exists(RedisKeys.cluster.lock(name))).toBe(true);

        expect(await locks.release(name, "a")).toBe(true);
        expect(await redis.exists(RedisKeys.cluster.lock(name))).toBe(false);
        expect(await locks.acquire(name, "b", 30000)).toBe(true);
    });

    test("only the holder extends the lock", async (): Promise<void> => {
        await locks.acquire(name, "a", 1000);

        expect(await locks.extend(name, "b", 60000)).toBe(false);
        expect(await redis.ttl(RedisKeys.cluster.lock(name))).toBeLessThanOrEqual(1000);

        expect(await locks.extend(name, "a", 60000)).toBe(true);
        expect(await redis.ttl(RedisKeys.cluster.lock(name))).toBeGreaterThan(59000);
    });

    test("an expired lock is free again – a crashed holder doesn't block it forever", async (): Promise<void> => {
        await locks.acquire(name, "a", 50);
        await Bun.sleep(80);

        expect(await locks.acquire(name, "b", 30000)).toBe(true);
        // The old holder can neither extend nor free the new holder's lock.
        expect(await locks.extend(name, "a", 30000)).toBe(false);
        expect(await locks.release(name, "a")).toBe(false);
        expect(await redis.raw.get(RedisKeys.cluster.lock(name))).toBe("b");
    });

    test("release with keepMs lets the lock expire later instead of freeing it", async (): Promise<void> => {
        await locks.acquire(name, "a", 30000);

        expect(await locks.release(name, "a", 5000)).toBe(true);
        expect(await locks.acquire(name, "b", 30000)).toBe(false);
        const ttl: number = await redis.ttl(RedisKeys.cluster.lock(name));
        expect(ttl).toBeGreaterThan(4000);
        expect(ttl).toBeLessThanOrEqual(5000);
    });
});
