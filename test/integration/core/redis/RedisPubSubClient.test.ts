import {afterAll, afterEach, beforeAll, beforeEach, describe, expect, test} from "bun:test";
import {RedisPubSubClient} from "@core/redis/RedisPubSubClient.ts";
import {TestRedis} from "../../TestRedis.ts";

describe.skipIf(!TestRedis.available)("RedisPubSubClient against Redis", (): void => {
    let redis: TestRedis;
    let pubSub: RedisPubSubClient;
    let received: string[];

    /** Waits until a condition holds – messages arrive asynchronously. */
    async function until(condition: () => boolean, timeoutMs: number = 3000): Promise<void> {
        const giveUpAt: number = Date.now() + timeoutMs;
        while (!condition()) {
            if (Date.now() > giveUpAt) throw new Error("timed out");
            await Bun.sleep(5);
        }
    }

    /** Ids of the Pub/Sub connections Redis has right now. */
    async function pubSubClientIds(): Promise<Set<string>> {
        const list: string = String(await redis.raw.send("CLIENT", ["LIST", "TYPE", "pubsub"]));
        return new Set<string>([...list.matchAll(/(?:^|\n)id=(\d+)/g)].map((match: RegExpExecArray): string => match[1]));
    }

    beforeAll(async (): Promise<void> => {
        redis = await TestRedis.connect();
    });

    beforeEach((): void => {
        redis.reset();
        received = [];
        pubSub = new RedisPubSubClient();
    });

    afterEach(async (): Promise<void> => {
        pubSub.close();
        await redis.clear();
    });

    afterAll(async (): Promise<void> => await redis.close());

    test("a subscribed channel gets what is published on it – and only on it", async (): Promise<void> => {
        const channel: string = `${redis.prefix}:channel-a`;
        await pubSub.subscribe(channel, (message: string): void => {
            received.push(message);
        });

        expect(await redis.client.publish(channel, "one")).toBe(1);
        expect(await redis.client.publish(`${redis.prefix}:channel-b`, "other")).toBe(0);
        await redis.client.publish(channel, "two");

        await until((): boolean => received.length === 2);
        expect(received).toEqual(["one", "two"]);
        expect(pubSub.isConnected()).toBe(true);
    });

    test("a failing listener doesn't end the subscription", async (): Promise<void> => {
        const channel: string = `${redis.prefix}:channel-a`;
        await pubSub.subscribe(channel, (message: string): void => {
            if (message === "boom") throw new Error("listener failed");
            received.push(message);
        });

        await redis.client.publish(channel, "boom");
        await redis.client.publish(channel, "after");

        await until((): boolean => received.length === 1);
        expect(received).toEqual(["after"]);
        expect(redis.logger.messages("warn")).toContain("A Pub/Sub listener failed");
    });

    test("after a lost connection it connects again and subscribes every channel again", async (): Promise<void> => {
        const channel: string = `${redis.prefix}:channel-a`;
        const before: Set<string> = await pubSubClientIds();
        await pubSub.subscribe(channel, (message: string): void => {
            received.push(message);
        });
        const ours: string[] = [...await pubSubClientIds()].filter((id: string): boolean => !before.has(id));
        expect(ours).toHaveLength(1);

        // Redis drops the connection (as on a restart) – only ours, the Redis may serve others. The first reconnect
        // comes after 1 s.
        await redis.raw.send("CLIENT", ["KILL", "ID", ours[0]]);
        await until((): boolean => !pubSub.isConnected());
        await until((): boolean => redis.logger.messages("success").includes("Pub/Sub connection back, channels subscribed again"));

        await redis.client.publish(channel, "after reconnect");
        await until((): boolean => received.length === 1);
        expect(received).toEqual(["after reconnect"]);
    });
});
