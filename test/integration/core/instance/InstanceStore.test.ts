import {afterAll, afterEach, beforeAll, beforeEach, describe, expect, test} from "bun:test";
import {InstanceStore} from "@core/instance/InstanceStore.ts";
import {RedisKeys} from "@core/redis/RedisKeys.ts";
import {RedisPubSubClient} from "@core/redis/RedisPubSubClient.ts";
import {provideBean} from "../../../helpers.ts";
import {TestRedis} from "../../TestRedis.ts";

describe.skipIf(!TestRedis.available)("InstanceStore against Redis", (): void => {
    let redis: TestRedis;
    let instances: InstanceStore;
    let pubSub: RedisPubSubClient;

    beforeAll(async (): Promise<void> => {
        redis = await TestRedis.connect();
    });

    beforeEach((): void => {
        redis.reset();
        pubSub = new RedisPubSubClient();
        provideBean("redisPubSubClient", pubSub);
        instances = new InstanceStore();
    });

    afterEach(async (): Promise<void> => {
        pubSub.close();
        await redis.clear();
    });
    afterAll(async (): Promise<void> => await redis.close());

    test("the sign of life is stored with its TTL, a renewal resets it", async (): Promise<void> => {
        await instances.markAlive({instanceId: "i1", startedAt: 1, protocol: 1}, 1000);
        await instances.markAlive({instanceId: "i1", startedAt: 1, protocol: 1}, 15000);

        expect(await redis.json(RedisKeys.instances.alive("i1"))).toEqual({instanceId: "i1", startedAt: 1, protocol: 1});
        expect(await redis.ttl(RedisKeys.instances.alive("i1"))).toBeGreaterThan(14000);
    });

    test("getAlive returns only the instances whose sign of life still exists", async (): Promise<void> => {
        await instances.markAlive({instanceId: "alive", startedAt: 1, protocol: 1}, 15000);
        await instances.markAlive({instanceId: "stopped", startedAt: 1, protocol: 1}, 15000);
        await instances.markAlive({instanceId: "crashed", startedAt: 1, protocol: 1}, 50);
        await instances.remove("stopped");
        await Bun.sleep(80);

        expect([...await instances.getAlive(["alive", "stopped", "crashed", "never"])]).toEqual(["alive"]);
        expect(await instances.getAlive([])).toEqual(new Set<string>());
    });

    test("a message reaches only the inbox of its instance; nobody listening = false", async (): Promise<void> => {
        const received: string[] = [];
        await instances.subscribe("i1", (message: string): void => {
            received.push(message);
        });

        expect(await instances.publish("i1", "hello")).toBe(true);
        expect(await instances.publish("i2", "lost")).toBe(false);

        const giveUpAt: number = Date.now() + 3000;
        while (received.length === 0 && Date.now() < giveUpAt) await Bun.sleep(5);
        expect(received).toEqual(["hello"]);
    });

    test("the index keeps every instance until it is forgotten; getGone lists those without a sign of life", async (): Promise<void> => {
        await instances.markAlive({instanceId: "alive", startedAt: 1, protocol: 1}, 15000);
        await instances.markAlive({instanceId: "stopped", startedAt: 1, protocol: 1}, 15000);
        await instances.markAlive({instanceId: "crashed", startedAt: 1, protocol: 1}, 50);
        await instances.remove("stopped");
        await Bun.sleep(80);

        expect((await instances.getGone()).sort()).toEqual(["crashed", "stopped"]);

        await instances.forget(["crashed", "stopped"]);
        expect(await instances.getGone()).toEqual([]);
        expect(await redis.client.getSetMembers(RedisKeys.instances.index())).toEqual(["alive"]);
    });

    test("getRunningProtocols reads the protocol of every running instance – null if its sign of life has none", async (): Promise<void> => {
        await instances.markAlive({instanceId: "current", startedAt: 1, protocol: 1}, 15000);
        await instances.markAlive({instanceId: "newer", startedAt: 1, protocol: 2}, 15000);
        await instances.markAlive({instanceId: "stopped", startedAt: 1, protocol: 1}, 15000);
        await instances.remove("stopped");
        // A sign of life from a version before the protocol existed.
        await instances.markAlive({instanceId: "older", startedAt: 1, protocol: 1}, 15000);
        await redis.client.set(RedisKeys.instances.alive("older"), {instanceId: "older", startedAt: 1});

        expect(await instances.getRunningProtocols()).toEqual(new Map<string, number | null>([
            ["current", 1],
            ["newer", 2],
            ["older", null],
        ]));
    });

    test("claimProtocol writes the protocol once – later instances get the stored one", async (): Promise<void> => {
        expect(await instances.claimProtocol(1)).toBe(1);
        expect(await instances.claimProtocol(2)).toBe(1);
        expect(await redis.json(RedisKeys.meta.protocol())).toBe(1);
    });
});
