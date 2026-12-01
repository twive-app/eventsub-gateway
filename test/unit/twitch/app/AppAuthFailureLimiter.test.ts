import {afterEach, beforeEach, describe, expect, setSystemTime, test} from "bun:test";
import {ProxyService} from "@core/proxy/ProxyService.ts";
import {AppAuthFailureLimiter} from "@twitch/app/AppAuthFailureLimiter.ts";
import {loadConfig, provideBean} from "../../../helpers.ts";
import {AppAuthFailureStoreMockup} from "../../../mockups/AppAuthFailureStoreMockup.ts";
import {ConfigManagerMockup} from "../../../mockups/ConfigManagerMockup.ts";
import {LoggerMockup} from "../../../mockups/LoggerMockup.ts";

const start: Date = new Date(2026, 10, 17, 12, 0, 0);
const address: string = "203.0.113.5";
let logger: LoggerMockup;
let store: AppAuthFailureStoreMockup;

/** A limiter – one instance of the gateway – with these GATEWAY_ variables, on the shared store. */
function createLimiter(env: Record<string, string> = {}): AppAuthFailureLimiter {
    provideBean("configManager", new ConfigManagerMockup(loadConfig(env)));
    provideBean("proxyService", new ProxyService());
    provideBean("logger", logger);
    provideBean("appAuthFailureStore", store);
    const limiter: AppAuthFailureLimiter = new AppAuthFailureLimiter();
    // Bound now – a second limiter of the same test gets its own configuration.
    void limiter.isBlocked("0.0.0.0");
    return limiter;
}

beforeEach((): void => {
    setSystemTime(start);
    logger = new LoggerMockup();
    store = new AppAuthFailureStoreMockup();
});

afterEach((): void => {
    setSystemTime();
});

describe("AppAuthFailureLimiter", (): void => {
    test("the limit blocks the address until the window ends", async (): Promise<void> => {
        const limiter: AppAuthFailureLimiter = createLimiter({GATEWAY_AUTH_FAILURE_LIMIT: "3", GATEWAY_AUTH_FAILURE_WINDOW_MS: "60000"});
        await limiter.recordFailure(address);
        await limiter.recordFailure(address);
        expect(limiter.isBlocked(address)).toBe(false);

        await limiter.recordFailure(address);
        expect(limiter.isBlocked(address)).toBe(true);
        expect(limiter.isBlocked("203.0.113.6")).toBe(false);

        setSystemTime(new Date(start.getTime() + 60000));
        expect(limiter.isBlocked(address)).toBe(false);
    });

    test("failures on every instance add up – the others see the block before their next attempt", async (): Promise<void> => {
        const first: AppAuthFailureLimiter = createLimiter({GATEWAY_AUTH_FAILURE_LIMIT: "3"});
        const second: AppAuthFailureLimiter = createLimiter({GATEWAY_AUTH_FAILURE_LIMIT: "3"});

        await first.recordFailure(address);
        await second.recordFailure(address);
        await first.recordFailure(address);

        expect(first.isBlocked(address)).toBe(true);
        // The second one learns it from Redis when the address tries again.
        expect(second.isBlocked(address)).toBe(false);
        expect(await second.checkBlocked(address)).toBe(true);
        expect(second.isBlocked(address)).toBe(true);
    });

    test("the block is logged once, by the instance whose failure reached the limit", async (): Promise<void> => {
        const first: AppAuthFailureLimiter = createLimiter({GATEWAY_AUTH_FAILURE_LIMIT: "2"});
        const second: AppAuthFailureLimiter = createLimiter({GATEWAY_AUTH_FAILURE_LIMIT: "2"});
        for (let i: number = 0; i < 3; i++) {
            await first.recordFailure(address);
            await second.recordFailure(address);
        }
        expect(logger.messages("warn")).toEqual(["Too many failed authentications, address blocked"]);
    });

    test("failures of an ended window don't count anymore", async (): Promise<void> => {
        const limiter: AppAuthFailureLimiter = createLimiter({GATEWAY_AUTH_FAILURE_LIMIT: "2", GATEWAY_AUTH_FAILURE_WINDOW_MS: "60000"});
        await limiter.recordFailure(address);

        setSystemTime(new Date(start.getTime() + 61000));
        await limiter.recordFailure(address);
        expect(limiter.isBlocked(address)).toBe(false);
        expect(await limiter.checkBlocked(address)).toBe(false);
    });

    test("limit 0 turns the block off – Redis isn't asked", async (): Promise<void> => {
        const limiter: AppAuthFailureLimiter = createLimiter({GATEWAY_AUTH_FAILURE_LIMIT: "0"});
        store.down = true;
        for (let i: number = 0; i < 20; i++) await limiter.recordFailure(address);
        expect(await limiter.checkBlocked(address)).toBe(false);
        expect(logger.messages("warn")).toEqual([]);
    });

    test("without Redis this instance counts alone – and still blocks", async (): Promise<void> => {
        const limiter: AppAuthFailureLimiter = createLimiter({GATEWAY_AUTH_FAILURE_LIMIT: "2"});
        store.down = true;

        await limiter.recordFailure(address);
        await limiter.recordFailure(address);

        expect(await limiter.checkBlocked(address)).toBe(true);
        expect(logger.messages("warn")).toContain("Could not count a failed authentication across instances");
        expect(logger.messages("warn")).toContain("Too many failed authentications, address blocked");
    });
});
