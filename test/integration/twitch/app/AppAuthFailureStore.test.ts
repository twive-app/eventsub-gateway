import {afterAll, afterEach, beforeAll, beforeEach, describe, expect, test} from "bun:test";
import {RedisKeys} from "@core/redis/RedisKeys.ts";
import {AppAuthFailureStore, type AuthFailureCount} from "@twitch/app/AppAuthFailureStore.ts";
import {TestRedis} from "../../TestRedis.ts";

const address: string = "203.0.113.5";

describe.skipIf(!TestRedis.available)("AppAuthFailureStore against Redis", (): void => {
    let redis: TestRedis;
    let failures: AppAuthFailureStore;

    beforeAll(async (): Promise<void> => {
        redis = await TestRedis.connect();
    });

    beforeEach((): void => {
        redis.reset();
        failures = new AppAuthFailureStore();
    });

    afterEach(async (): Promise<void> => await redis.clear());
    afterAll(async (): Promise<void> => await redis.close());

    test("failures add up within the window the first one started", async (): Promise<void> => {
        expect((await failures.record(address, 60000)).count).toBe(1);
        // A longer window of a later failure doesn't extend the running one.
        const second: AuthFailureCount = await failures.record(address, 600000);

        expect(second.count).toBe(2);
        expect(second.remainingMs).toBeWithin(59000, 60001);
        expect(await redis.ttl(RedisKeys.addresses.authFailures(address))).toBeWithin(59000, 60001);
        expect(await failures.get(address)).toMatchObject({count: 2});
    });

    test("after the window the address starts again from zero", async (): Promise<void> => {
        await failures.record(address, 50);
        await Bun.sleep(80);

        expect(await failures.get(address)).toBeNull();
        expect((await failures.record(address, 60000)).count).toBe(1);
    });

    test("an address without failures has none", async (): Promise<void> => {
        expect(await failures.get("203.0.113.6")).toBeNull();
    });
});
