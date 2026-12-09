import {afterEach, beforeEach, describe, expect, test} from "bun:test";
import {MetricsRegistry} from "@core/metrics/MetricsRegistry.ts";
import {TwitchRateLimitHelper} from "@twitch/TwitchRateLimitHelper.ts";
import {TwitchRateLimiter} from "@twitch/TwitchRateLimiter.ts";
import {loadConfig, provideBean} from "../../helpers.ts";
import {ConfigManagerMockup} from "../../mockups/ConfigManagerMockup.ts";
import {LoggerMockup} from "../../mockups/LoggerMockup.ts";
import {TwitchRateLimitStoreMockup} from "../../mockups/TwitchRateLimitStoreMockup.ts";

const app: string = "gp762nuuoqcoxypju8c569th9wz7q5";
let config: ConfigManagerMockup;
let store: TwitchRateLimitStoreMockup;
let logger: LoggerMockup;
let metrics: MetricsRegistry;
let limiter: TwitchRateLimiter;

beforeEach((): void => {
    config = new ConfigManagerMockup(loadConfig());
    store = new TwitchRateLimitStoreMockup();
    logger = new LoggerMockup();
    metrics = new MetricsRegistry();
    provideBean("configManager", config);
    provideBean("twitchRateLimitStore", store);
    provideBean("logger", logger);
    provideBean("metricsRegistry", metrics);
    provideBean("appStore", {getClientIds: async (): Promise<string[]> => [app, "other"]});
    limiter = new TwitchRateLimiter();
});

afterEach((): void => {
    limiter.stop();
});

/** Whether the promise settled within `ms`. */
async function settlesWithin(promise: Promise<unknown>, ms: number): Promise<boolean> {
    return await Promise.race([
        promise.then((): boolean => true, (): boolean => true),
        Bun.sleep(ms).then((): boolean => false),
    ]);
}

describe("TwitchRateLimiter", (): void => {
    test("with points above the reserve every call goes out right away", async (): Promise<void> => {
        await limiter.acquire(app, "background");
        await limiter.acquire(app, "interactive");

        expect(store.tokens(app)).toBeCloseTo(798, 0);
        expect(metrics.get("twitch_rate_limit_throttled", {priority: "background"})).toBe(0);
    });

    test("background work waits for the points instead of failing, and counts the wait", async (): Promise<void> => {
        // Half a point short of what background work may take.
        store.setTokens(app, 100.5);

        const startedAt: number = Date.now();
        await limiter.acquire(app, "background");

        expect(Date.now() - startedAt).toBeGreaterThanOrEqual(30);
        expect(metrics.get("twitch_rate_limit_throttled", {priority: "background"})).toBe(1);
        expect(metrics.get("twitch_rate_limit_wait_seconds", {priority: "background"})).toBeGreaterThan(0);
    });

    test("interactive calls use the reserve – background work leaves it", async (): Promise<void> => {
        store.setTokens(app, 50);

        await limiter.acquire(app, "interactive");
        expect(store.tokens(app)).toBeCloseTo(49, 0);

        expect(await settlesWithin(limiter.acquire(app, "background"), 50)).toBe(false);
    });

    test("a background wait of more than a few seconds is logged once per app", async (): Promise<void> => {
        store.setTokens(app, 0);
        const waiting: Promise<void> = limiter.acquire(app, "background").catch((): void => undefined);
        const second: Promise<void> = limiter.acquire(app, "background").catch((): void => undefined);
        await Bun.sleep(10);

        expect(logger.messages("info")).toEqual(["Twitch's request bucket is low, background work waits"]);
        limiter.stop();
        await Promise.all([waiting, second]);
    });

    test("shutting down ends every wait at once – and waits after it right away", async (): Promise<void> => {
        store.setTokens(app, 0);
        const waiting: Promise<void> = limiter.acquire(app, "background");
        await Bun.sleep(5);

        limiter.stop();
        const error: unknown = await waiting.catch((caught: unknown): unknown => caught);
        expect(TwitchRateLimitHelper.isAborted(error)).toBe(true);
        const later: unknown = await limiter.wait(10).catch((caught: unknown): unknown => caught);
        expect(TwitchRateLimitHelper.isAborted(later)).toBe(true);
    });

    test("calls with points left still go out while the gateway shuts down", async (): Promise<void> => {
        limiter.stop();
        await limiter.acquire(app, "background");
        expect(store.tokens(app)).toBeCloseTo(799, 0);
    });

    test("Twitch's headers align the bucket – what the developer spent counts", async (): Promise<void> => {
        await limiter.sync(app, {
            "ratelimit-limit": "800",
            "ratelimit-remaining": "120",
        });
        expect(store.tokens(app)).toBeCloseTo(120, 0);

        await limiter.sync(app, {});
        expect(store.tokens(app)).toBeCloseTo(120, 0);
    });

    test("without Redis every instance counts on its own bucket", async (): Promise<void> => {
        store.down = true;

        await limiter.acquire(app, "interactive");
        await limiter.sync(app, {
            "ratelimit-remaining": "100",
        });
        // The own bucket now has 100 points – background work has to wait for the reserve.
        expect(await settlesWithin(limiter.acquire(app, "background"), 50)).toBe(false);
        expect(logger.messages("warn")).toContain("Could not reach Twitch's shared request bucket, counting on this instance");
    });

    test("/health counts the apps below the reserve", async (): Promise<void> => {
        store.setTokens(app, 20);
        expect(await limiter.countBelowReserve()).toBe(1);

        config.set(loadConfig({TWITCH_RATE_LIMIT_RESERVE: "0"}));
        expect(await limiter.countBelowReserve()).toBe(0);
    });

    test("forgets its own buckets after a while without calls", async (): Promise<void> => {
        store.down = true;
        await limiter.sync(app, {
            "ratelimit-remaining": "0",
        });
        const later: number = Date.now() + 11 * 60 * 1000;
        const realNow: () => number = Date.now;
        Date.now = (): number => later;
        try {
            limiter.removeIdle();
        } finally {
            Date.now = realNow;
        }

        // A new, full bucket: background work goes out at once instead of waiting for the reserve.
        expect(await settlesWithin(limiter.acquire(app, "background"), 50)).toBe(true);
    });
});
