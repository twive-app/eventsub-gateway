import {afterEach, beforeEach, describe, expect, setSystemTime, test} from "bun:test";
import {ProxyService} from "@core/proxy/ProxyService.ts";
import {GatewayCloseCode} from "@gateway/GatewayProtocol.ts";
import {ConnectionLimitManager} from "@gateway/connection/ConnectionLimitManager.ts";
import type {SocketData} from "@gateway/connection/ConnectionRegistry.ts";
import {AppAuthFailureLimiter} from "@twitch/app/AppAuthFailureLimiter.ts";
import {loadConfig, provideBean} from "../../../helpers.ts";
import {AppAuthFailureStoreMockup} from "../../../mockups/AppAuthFailureStoreMockup.ts";
import {ConfigManagerMockup} from "../../../mockups/ConfigManagerMockup.ts";
import {LoggerMockup} from "../../../mockups/LoggerMockup.ts";

const start: Date = new Date(2026, 10, 17, 12, 0, 0);
let appAuthFailureLimiter: AppAuthFailureLimiter;
let logger: LoggerMockup;
// The connection counters in "Redis": address key → connections on every instance, and each instance's share.
let shared: Map<string, number>;
let shares: Map<string, Map<string, number>>;
let redisDown: boolean;
let gone: string[];
let forgotten: string[];

/** A manager with these GATEWAY_ variables. */
function limits(env: Record<string, string> = {}): ConnectionLimitManager {
    provideBean("configManager", new ConfigManagerMockup(loadConfig(env)));
    provideBean("proxyService", new ProxyService());
    logger = new LoggerMockup();
    provideBean("logger", logger);
    provideBean("appAuthFailureStore", new AppAuthFailureStoreMockup());
    provideBean("instanceManager", {
        instanceId: "this",
        goneInstances: async (): Promise<string[]> => gone,
        forgetGone: async (instanceIds: string[]): Promise<void> => {
            forgotten.push(...instanceIds);
        },
    });
    provideBean("lockService", {
        tryRun: async (_name: string[], task: () => Promise<void>): Promise<boolean> => {
            await task();
            return true;
        },
    });
    provideBean("connectionLimitStore", {
        acquire: async (instanceId: string, key: string, limit: number): Promise<boolean> => {
            if (redisDown) throw new Error("Redis is not connected");
            if ((shared.get(key) ?? 0) >= limit) return false;
            shared.set(key, (shared.get(key) ?? 0) + 1);
            const share: Map<string, number> = shares.get(instanceId) ?? new Map<string, number>();
            share.set(key, (share.get(key) ?? 0) + 1);
            shares.set(instanceId, share);
            return true;
        },
        release: async (instanceId: string, key: string): Promise<void> => {
            shared.set(key, (shared.get(key) ?? 0) - 1);
            shares.get(instanceId)?.set(key, (shares.get(instanceId)?.get(key) ?? 0) - 1);
        },
        releaseInstance: async (instanceId: string): Promise<number> => {
            const share: Map<string, number> = shares.get(instanceId) ?? new Map<string, number>();
            for (const [key, count] of share) shared.set(key, (shared.get(key) ?? 0) - count);
            shares.delete(instanceId);
            return share.size;
        },
    });
    appAuthFailureLimiter = new AppAuthFailureLimiter();
    provideBean("appAuthFailureLimiter", appAuthFailureLimiter);
    return new ConnectionLimitManager();
}

beforeEach((): void => {
    setSystemTime(start);
    shared = new Map<string, number>();
    shares = new Map<string, Map<string, number>>();
    redisDown = false;
    gone = [];
    forgotten = [];
});

afterEach((): void => {
    setSystemTime();
});

describe("ConnectionLimitManager connections", (): void => {
    test("limit per address – another address isn't affected, release frees the slot", (): void => {
        const manager: ConnectionLimitManager = limits({GATEWAY_MAX_CONNECTIONS_PER_IP: "2"});
        expect(manager.acquire("203.0.113.5")).toBeNull();
        expect(manager.acquire("203.0.113.5")).toBeNull();
        expect(manager.acquire("203.0.113.5")).toEqual({code: GatewayCloseCode.RateLimited, reason: "Too many connections from your address"});
        expect(manager.acquire("203.0.113.6")).toBeNull();

        manager.release("203.0.113.5");
        expect(manager.acquire("203.0.113.5")).toBeNull();
    });

    test("total limit over all addresses", (): void => {
        const manager: ConnectionLimitManager = limits({GATEWAY_MAX_CONNECTIONS: "2"});
        expect(manager.acquire("203.0.113.5")).toBeNull();
        expect(manager.acquire("203.0.113.6")).toBeNull();
        expect(manager.acquire("203.0.113.7")).toEqual({code: GatewayCloseCode.RateLimited, reason: "Too many connections, try again later"});
    });

    test("IPv6 addresses of one /64 share their limit", (): void => {
        const manager: ConnectionLimitManager = limits({GATEWAY_MAX_CONNECTIONS_PER_IP: "1"});
        expect(manager.acquire("2001:db8::1")).toBeNull();
        expect(manager.acquire("2001:db8::2")).not.toBeNull();
        expect(manager.acquire("2001:db8:0:1::1")).toBeNull();
    });

    test("releasing an address without a connection doesn't free a slot of another", (): void => {
        const manager: ConnectionLimitManager = limits({GATEWAY_MAX_CONNECTIONS: "1"});
        manager.release("203.0.113.9");
        expect(manager.acquire("203.0.113.5")).toBeNull();
        expect(manager.acquire("203.0.113.6")).not.toBeNull();
    });
});

describe("ConnectionLimitManager auth failure block", (): void => {
    test("a blocked address gets no new connection until its window ends", async (): Promise<void> => {
        const manager: ConnectionLimitManager = limits({GATEWAY_AUTH_FAILURE_LIMIT: "1", GATEWAY_AUTH_FAILURE_WINDOW_MS: "60000"});
        await appAuthFailureLimiter.recordFailure("203.0.113.5");

        const blocked: {code: GatewayCloseCode; reason: string} = {code: GatewayCloseCode.RateLimited, reason: "Too many failed authentication attempts, try again later"};
        expect(manager.acquire("203.0.113.5")).toEqual(blocked);
        expect(manager.getAuthRejection("203.0.113.5")).toEqual(blocked);
        expect(manager.acquire("203.0.113.6")).toBeNull();

        setSystemTime(new Date(start.getTime() + 60000));
        expect(manager.acquire("203.0.113.5")).toBeNull();
    });
});

describe("ConnectionLimitManager across instances", (): void => {
    /** The data of a socket from this address, as the upgrade made it. */
    function socketData(remoteAddress: string = "203.0.113.5"): SocketData {
        return {connectionId: "c1", remoteAddress, socketAddress: remoteAddress, rejection: null, sharedSlot: false};
    }

    test("connections of an address on other instances count – beyond the limit the socket is rejected", async (): Promise<void> => {
        const manager: ConnectionLimitManager = limits({GATEWAY_MAX_CONNECTIONS_PER_IP: "2"});
        // The other instance has one connection of this address already.
        shared.set("203.0.113.5", 1);

        const first: SocketData = socketData();
        expect(await manager.acquireAcrossInstances(first)).toBeNull();
        expect(first.sharedSlot).toBe(true);
        expect(await manager.acquireAcrossInstances(socketData())).toEqual({
            code: GatewayCloseCode.RateLimited,
            reason: "Too many connections from your address",
        });
    });

    test("the close gives the slot back once", async (): Promise<void> => {
        const manager: ConnectionLimitManager = limits({GATEWAY_MAX_CONNECTIONS_PER_IP: "2"});
        const data: SocketData = socketData();
        await manager.acquireAcrossInstances(data);

        manager.releaseAcrossInstances(data);
        manager.releaseAcrossInstances(data);
        await Bun.sleep(0);

        expect(shared.get("203.0.113.5")).toBe(0);
        expect(data.sharedSlot).toBe(false);
    });

    test("without a limit per address Redis isn't asked", async (): Promise<void> => {
        const manager: ConnectionLimitManager = limits({GATEWAY_MAX_CONNECTIONS_PER_IP: "0"});
        redisDown = true;
        const data: SocketData = socketData();

        expect(await manager.acquireAcrossInstances(data)).toBeNull();
        expect(data.sharedSlot).toBe(false);
        expect(logger.messages("warn")).toEqual([]);
    });

    test("without Redis only this instance's limit applies – the socket is let in", async (): Promise<void> => {
        const manager: ConnectionLimitManager = limits({GATEWAY_MAX_CONNECTIONS_PER_IP: "2"});
        redisDown = true;
        const data: SocketData = socketData();

        expect(await manager.acquireAcrossInstances(data)).toBeNull();
        expect(data.sharedSlot).toBe(false);
        expect(logger.messages("warn")).toEqual(["Could not count the connection across instances, only this instance's limit applies"]);
    });

    test("the connections of a gone instance no longer count against their addresses", async (): Promise<void> => {
        const manager: ConnectionLimitManager = limits({GATEWAY_MAX_CONNECTIONS_PER_IP: "1"});
        shared.set("203.0.113.5", 1);
        shares.set("crashed", new Map<string, number>([["203.0.113.5", 1]]));
        gone = ["crashed"];
        expect(await manager.acquireAcrossInstances(socketData())).not.toBeNull();

        await manager.releaseGoneInstances();

        expect(forgotten).toEqual(["crashed"]);
        expect(logger.messages("info")).toEqual(["Connections of a gone instance no longer count"]);
        expect(await manager.acquireAcrossInstances(socketData())).toBeNull();
    });
});
