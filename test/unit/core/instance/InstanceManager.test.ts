import {beforeEach, describe, expect, test} from "bun:test";
import z from "zod";
import {InstanceMessage} from "@core/bean/BeanDecorators.ts";
import {clusterProtocol, InstanceManager} from "@core/instance/InstanceManager.ts";
import type {InstanceAlive} from "@core/instance/InstanceStore.ts";
import {provideBean} from "../../../helpers.ts";
import {type LogEntry, LoggerMockup} from "../../../mockups/LoggerMockup.ts";

/** A bean with a handler for messages from other instances. */
class TestReceiver {
    public readonly received: {text: string}[] = [];

    @InstanceMessage("test:echo", z.object({text: z.string()}))
    public echo(data: {text: string}): void {
        if (data.text === "fail") throw new Error("handler failed");
        this.received.push(data);
    }
}

describe("InstanceManager", (): void => {
    let logger: LoggerMockup;
    let receiver: TestReceiver;
    let published: {instanceId: string; message: string}[];
    let inbox: ((message: string) => void) | null;
    let marked: {alive: InstanceAlive; ttlMs: number}[];
    let removed: string[];
    let alive: Set<string>;
    let redisDown: boolean;
    let gone: string[];
    let forgotten: string[];
    let running: Map<string, number | null>;
    let dataProtocol: number | null;
    let shutdowns: {reason: string; exitCode: number}[];

    beforeEach((): void => {
        logger = new LoggerMockup();
        marked = [];
        removed = [];
        alive = new Set<string>();
        redisDown = false;
        gone = [];
        forgotten = [];
        running = new Map<string, number | null>();
        dataProtocol = null;
        shutdowns = [];
        published = [];
        inbox = null;
        receiver = new TestReceiver();
        provideBean("testReceiver", receiver);
        provideBean("logger", logger);
        provideBean("processManager", {
            shutdown: async (reason: string, exitCode: number): Promise<void> => {
                shutdowns.push({
                    reason,
                    exitCode,
                });
            },
        });
        provideBean("instanceStore", {
            claimProtocol: async (protocol: number): Promise<number> => {
                if (redisDown) throw new Error("Redis is not connected");
                dataProtocol ??= protocol;
                return dataProtocol;
            },
            getRunningProtocols: async (): Promise<Map<string, number | null>> => {
                if (redisDown) throw new Error("Redis is not connected");
                return running;
            },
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
            subscribe: async (_instanceId: string, listener: (message: string) => void): Promise<void> => {
                if (redisDown) throw new Error("Redis is not connected");
                inbox = listener;
            },
            getGone: async (): Promise<string[]> => gone,
            forget: async (instanceIds: string[]): Promise<void> => {
                forgotten.push(...instanceIds);
            },
            publish: async (instanceId: string, message: string): Promise<boolean> => {
                published.push({
                    instanceId,
                    message,
                });
                return instanceId !== "gone";
            },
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

    test("register listens to the inbox – a failure only warns, the sign of life is written anyway", async (): Promise<void> => {
        await new InstanceManager().register();
        expect(inbox).not.toBeNull();

        redisDown = true;
        const instance: InstanceManager = new InstanceManager();
        await instance.register().catch((): void => undefined);
        expect(logger.messages("warn")).toContain("Could not listen to the inbox of this instance yet");
    });

    test("send puts the type, the sender and the data into the inbox of the other instance", async (): Promise<void> => {
        const instance: InstanceManager = new InstanceManager();

        expect(await instance.send("other", "test:echo", {text: "hi"})).toBe(true);
        expect(await instance.send("gone", "test:echo", {text: "hi"})).toBe(false);

        expect(published[0].instanceId).toBe("other");
        expect(JSON.parse(published[0].message)).toEqual({type: "test:echo", from: instance.instanceId, data: {text: "hi"}});
        expect(receiver.received).toEqual([]);
    });

    test("a message to this instance is handled right away, without Redis", async (): Promise<void> => {
        const instance: InstanceManager = new InstanceManager();

        expect(await instance.send(instance.instanceId, "test:echo", {text: "local"})).toBe(true);

        expect(published).toEqual([]);
        expect(receiver.received).toEqual([{text: "local"}]);
    });

    test("a message from the inbox reaches its @InstanceMessage method with validated data", async (): Promise<void> => {
        await new InstanceManager().register();

        inbox?.(JSON.stringify({type: "test:echo", from: "other", data: {text: "hello"}}));
        await Bun.sleep(0);

        expect(receiver.received).toEqual([{text: "hello"}]);
    });

    test.each([
        ["no JSON", "{", "Invalid message in the inbox ignored"],
        ["no envelope", JSON.stringify({data: 1}), "Invalid message in the inbox ignored"],
        ["an unknown type", JSON.stringify({type: "test:unknown", from: "other", data: {}}), "Message of an unknown type ignored"],
        ["invalid data", JSON.stringify({type: "test:echo", from: "other", data: {text: 1}}), "Message with invalid data ignored"],
        ["a failing handler", JSON.stringify({type: "test:echo", from: "other", data: {text: "fail"}}), "Could not handle a message"],
    ])("a message with %s is only logged", async (_name: string, message: string, warning: string): Promise<void> => {
        await new InstanceManager().register();

        inbox?.(message);
        await Bun.sleep(0);

        expect(receiver.received).toEqual([]);
        expect(logger.messages("warn")).toEqual([warning]);
    });

    test("goneInstances lists the instances without a sign of life – never this one", async (): Promise<void> => {
        const instance: InstanceManager = new InstanceManager();
        gone = ["crashed", instance.instanceId];

        expect(await instance.goneInstances()).toEqual(["crashed"]);
        await instance.forgetGone(["crashed"]);
        expect(forgotten).toEqual(["crashed"]);
    });

    test("the sign of life carries the cluster protocol; instances with the same one may run side by side", async (): Promise<void> => {
        const instance: InstanceManager = new InstanceManager();
        running.set("other", clusterProtocol);
        running.set(instance.instanceId, clusterProtocol);

        await instance.register();

        expect(marked[0].alive.protocol).toBe(clusterProtocol);
        expect(shutdowns).toEqual([]);
    });

    test.each([
        ["another protocol", clusterProtocol + 1, `(protocol ${clusterProtocol + 1})`],
        ["no protocol", null, "(protocol unknown)"],
    ])("next to an instance with %s the gateway stops before it registers", async (_name: string, protocol: number | null, label: string): Promise<void> => {
        running.set("other", protocol);

        await new InstanceManager().register();

        expect(shutdowns).toEqual([{reason: "incompatible instance", exitCode: 1}]);
        expect(marked).toEqual([]);
        expect(inbox).toBeNull();
        expect(logger.messages("error")).toEqual(["Another gateway version runs on this Redis database, stop it first"]);
        expect(logger.entries.find((entry: LogEntry): boolean => entry.level === "error")?.fields?.instances).toEqual([`other ${label}`]);
    });

    test("the first instance writes its protocol to the data; data of the same protocol is fine", async (): Promise<void> => {
        await new InstanceManager().register();
        expect(dataProtocol).toBe(clusterProtocol);

        await new InstanceManager().register();
        expect(shutdowns).toEqual([]);
        expect(marked).toHaveLength(2);
    });

    test("on data of another protocol the gateway stops before it registers", async (): Promise<void> => {
        dataProtocol = clusterProtocol + 1;

        await new InstanceManager().register();

        expect(shutdowns).toEqual([{reason: "incompatible data", exitCode: 1}]);
        expect(marked).toEqual([]);
        expect(inbox).toBeNull();
        expect(logger.messages("error")).toEqual(["The data in this Redis database is from another gateway version"]);
    });

    test("if Redis can't tell the protocol of the data, it only warns and registers", async (): Promise<void> => {
        redisDown = true;

        await new InstanceManager().register().catch((): void => undefined);

        expect(shutdowns).toEqual([]);
        expect(logger.messages("warn")).toContain("Could not check the version of the data");
    });
});
