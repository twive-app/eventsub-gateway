import {beforeEach, describe, expect, test} from "bun:test";
import {InstanceManager} from "@core/instance/InstanceManager.ts";
import type {InstanceAlive} from "@core/instance/InstanceStore.ts";
import {provideBean} from "../../../helpers.ts";
import {LoggerMockup} from "../../../mockups/LoggerMockup.ts";

describe("InstanceManager", (): void => {
    let logger: LoggerMockup;
    let marked: {alive: InstanceAlive; ttlMs: number}[];
    let removed: string[];
    let alive: Set<string>;
    let redisDown: boolean;

    beforeEach((): void => {
        logger = new LoggerMockup();
        marked = [];
        removed = [];
        alive = new Set<string>();
        redisDown = false;
        provideBean("logger", logger);
        provideBean("instanceStore", {
            markAlive: async (entry: InstanceAlive, ttlMs: number): Promise<void> => {
                if (redisDown) throw new Error("Redis is not connected");
                marked.push({
                    alive: entry,
                    ttlMs,
                });
            },
            remove: async (instanceId: string): Promise<void> => {
                if (redisDown) throw new Error("Redis is not connected");
                removed.push(instanceId);
            },
            getAlive: async (instanceIds: string[]): Promise<Set<string>> =>
                new Set<string>(instanceIds.filter((instanceId: string): boolean => alive.has(instanceId))),
        });
    });

    test("every process gets its own id", (): void => {
        expect(new InstanceManager().instanceId).not.toBe(new InstanceManager().instanceId);
    });

    test("registers once Redis is reachable and renews the sign of life before it expires", async (): Promise<void> => {
        const instance: InstanceManager = new InstanceManager();

        await instance.register();
        await instance.renew();

        expect(marked).toHaveLength(2);
        expect(marked[0].alive.instanceId).toBe(instance.instanceId);
        // Renewed every 5 s – the TTL outlasts two missed renewals.
        expect(marked[0].ttlMs).toBeGreaterThan(10000);
        expect(logger.messages("success")).toEqual(["Instance registered"]);
    });

    test("a renewal while Redis is down only warns", async (): Promise<void> => {
        redisDown = true;
        await new InstanceManager().renew();

        expect(logger.messages("warn")).toEqual(["Could not renew the sign of life of this instance"]);
    });

    test("on shutdown the sign of life is removed; if Redis is down it expires on its own", async (): Promise<void> => {
        const instance: InstanceManager = new InstanceManager();
        await instance.unregister();
        expect(removed).toEqual([instance.instanceId]);

        redisDown = true;
        await instance.unregister();
        expect(logger.messages("warn")).toEqual(["Could not remove the sign of life, it expires on its own"]);
    });

    test("aliveInstances asks Redis about the others – this instance is always alive", async (): Promise<void> => {
        const instance: InstanceManager = new InstanceManager();
        alive.add("other-alive");

        const result: Set<string> = await instance.aliveInstances(["other-alive", "other-gone", instance.instanceId]);

        expect([...result].sort()).toEqual([instance.instanceId, "other-alive"].sort());
    });
});
