import {afterAll, afterEach, beforeAll, beforeEach, describe, expect, test} from "bun:test";
import {RedisKeys} from "@core/redis/RedisKeys.ts";
import {ConnectionLimitStore} from "@gateway/connection/ConnectionLimitStore.ts";
import {TestRedis} from "../../TestRedis.ts";

const address: string = "203.0.113.5";

describe.skipIf(!TestRedis.available)("ConnectionLimitStore against Redis", (): void => {
    let redis: TestRedis;
    let limits: ConnectionLimitStore;

    /** Connections of the address on every instance together, as stored. */
    async function count(): Promise<number> {
        return Number(await redis.raw.get(RedisKeys.gateway.addressConnections(address)) ?? 0);
    }

    beforeAll(async (): Promise<void> => {
        redis = await TestRedis.connect();
    });

    beforeEach((): void => {
        redis.reset();
        limits = new ConnectionLimitStore();
    });

    afterEach(async (): Promise<void> => await redis.clear());
    afterAll(async (): Promise<void> => await redis.close());

    test("the slots of an address are shared by every instance – beyond the limit none is taken", async (): Promise<void> => {
        expect(await limits.acquire("a", address, 3)).toBe(true);
        expect(await limits.acquire("b", address, 3)).toBe(true);
        expect(await limits.acquire("a", address, 3)).toBe(true);
        expect(await limits.acquire("b", address, 3)).toBe(false);

        expect(await count()).toBe(3);
        expect(await limits.acquire("b", "203.0.113.6", 3)).toBe(true);
    });

    test("a release gives one slot back – only one the instance took", async (): Promise<void> => {
        await limits.acquire("a", address, 2);
        await limits.acquire("a", address, 2);

        await limits.release("b", address);
        expect(await count()).toBe(2);

        await limits.release("a", address);
        await limits.release("a", address);
        await limits.release("a", address);
        expect(await count()).toBe(0);
        expect(await redis.exists(RedisKeys.gateway.addressConnections(address))).toBe(false);
    });

    test("releasing a gone instance undoes exactly its share", async (): Promise<void> => {
        await limits.acquire("crashed", address, 10);
        await limits.acquire("crashed", address, 10);
        await limits.acquire("crashed", "203.0.113.6", 10);
        await limits.acquire("alive", address, 10);

        expect(await limits.releaseInstance("crashed")).toBe(2);

        expect(await count()).toBe(1);
        expect(await redis.exists(RedisKeys.gateway.addressConnections("203.0.113.6"))).toBe(false);
        expect(await redis.exists(RedisKeys.gateway.instanceAddressConnections("crashed"))).toBe(false);
        // A late release of the gone instance changes nothing anymore.
        await limits.release("crashed", address);
        expect(await count()).toBe(1);
        expect(await limits.releaseInstance("never")).toBe(0);
    });

    test("limit 0 means no limit", async (): Promise<void> => {
        for (let i: number = 0; i < 5; i++) expect(await limits.acquire("a", address, 0)).toBe(true);
        expect(await count()).toBe(5);
    });
});
