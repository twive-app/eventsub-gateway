import {describe, expect, test} from "bun:test";
import {MainError} from "@core/error/ErrorReporter.ts";
import {HttpError} from "@core/http/HttpClient.ts";
import {
    TwitchRateLimitHelper,
    type TwitchRateLimitBucket,
    type TwitchRateLimitTake,
} from "@twitch/TwitchRateLimitHelper.ts";

const now: number = 1_000_000;

/** A bucket of Twitch's default size with these points, counted at `now`. */
function bucket(tokens: number, limit: number = 800): TwitchRateLimitBucket {
    return {
        tokens,
        updatedAt: now,
        limit,
    };
}

/** A 429 of Twitch with these headers. */
function tooManyRequests(headers: Record<string, string>): HttpError {
    return new HttpError(429, "POST", "https://api.twitch.tv/helix/eventsub/subscriptions", {}, {
        requestHeaders: {},
        requestBody: undefined,
        responseHeaders: headers,
    });
}

describe("TwitchRateLimitHelper", (): void => {
    test("a new bucket is full, an old one refills evenly – 800 points a minute, never more", (): void => {
        expect(TwitchRateLimitHelper.refill(null, now, 1)).toEqual(bucket(800));
        expect(TwitchRateLimitHelper.refill(bucket(0), now + 75, 1).tokens).toBeCloseTo(1);
        expect(TwitchRateLimitHelper.refill(bucket(0), now + 30000, 1).tokens).toBeCloseTo(400);
        expect(TwitchRateLimitHelper.refill(bucket(700), now + 60000, 1).tokens).toBe(800);
    });

    test("a clock that went back doesn't take points away", (): void => {
        expect(TwitchRateLimitHelper.refill(bucket(10), now - 5000, 1)).toEqual(bucket(10));
    });

    test("points are taken while the floor stays, otherwise the wait until it would", (): void => {
        const taken: TwitchRateLimitTake = TwitchRateLimitHelper.take(bucket(101), now, 1, 100, 1);
        expect(taken).toEqual({
            waitMs: 0,
            bucket: bucket(100),
        });

        const refused: TwitchRateLimitTake = TwitchRateLimitHelper.take(bucket(100), now, 1, 100, 1);
        expect(refused.waitMs).toBe(75);
        expect(refused.bucket.tokens).toBe(100);
    });

    test("background keeps the reserve, interactive may use it to the last point", (): void => {
        const reserve: number = 100;
        const background: number = TwitchRateLimitHelper.floorOf("background", reserve);
        const interactive: number = TwitchRateLimitHelper.floorOf("interactive", reserve);

        expect(TwitchRateLimitHelper.take(bucket(50), now, 1, background, 1).waitMs).toBe(3825);
        expect(TwitchRateLimitHelper.take(bucket(50), now, 1, interactive, 1).waitMs).toBe(0);
        expect(TwitchRateLimitHelper.take(bucket(0.5), now, 1, interactive, 1).waitMs).toBe(38);
    });

    test("the share shrinks the bucket and its refill – the rest is the developer's", (): void => {
        expect(TwitchRateLimitHelper.refill(null, now, 0.5).tokens).toBe(400);
        expect(TwitchRateLimitHelper.refill(bucket(0), now + 30000, 0.5).tokens).toBeCloseTo(200);
        // 400 points a minute: one point every 150 ms.
        expect(TwitchRateLimitHelper.take(bucket(0), now, 1, 0, 0.5).waitMs).toBe(150);
    });

    test("a reserve the gateway's part can't keep is lowered – background still crawls on", (): void => {
        // Share 0.1 = 80 points, reserve 100: background may take the last point of a full bucket.
        expect(TwitchRateLimitHelper.take(null, now, 1, 100, 0.1).waitMs).toBe(0);
        expect(TwitchRateLimitHelper.take(bucket(78), now, 1, 100, 0.1).waitMs).toBeGreaterThan(0);
    });

    test("Twitch's points left lower the bucket, never raise it – minus the developer's part", (): void => {
        const synced: (tokens: number, remaining: number, share: number) => number = (
            tokens: number,
            remaining: number,
            share: number,
        ): number => TwitchRateLimitHelper.sync(bucket(tokens), now, {
            limit: 800,
            remaining,
        }, share).tokens;

        expect(synced(500, 300, 1)).toBe(300);
        expect(synced(200, 700, 1)).toBe(200);
        // Share 0.75: 200 of Twitch's points are the developer's.
        expect(synced(600, 500, 0.75)).toBe(300);
        expect(synced(600, 100, 0.75)).toBe(0);
    });

    test("another Ratelimit-Limit is taken over – and the bucket refills at its pace", (): void => {
        const synced: TwitchRateLimitBucket = TwitchRateLimitHelper.sync(bucket(800), now, {
            limit: 1200,
            remaining: null,
        }, 1);
        expect(synced.limit).toBe(1200);
        expect(TwitchRateLimitHelper.refill(synced, now + 60000, 1).tokens).toBe(1200);
        expect(TwitchRateLimitHelper.take(bucket(0, 1200), now, 1, 0, 1).waitMs).toBe(50);

        const smaller: TwitchRateLimitBucket = TwitchRateLimitHelper.sync(bucket(800), now, {
            limit: 400,
            remaining: null,
        }, 1);
        expect(smaller).toEqual(bucket(400, 400));
    });

    test("a response without the headers leaves the bucket as it is", (): void => {
        expect(TwitchRateLimitHelper.sync(bucket(42), now, {
            limit: null,
            remaining: null,
        }, 1)).toEqual(bucket(42));
    });

    test("below the reserve is where background work would wait", (): void => {
        expect(TwitchRateLimitHelper.isBelowReserve(bucket(99), now, 100, 1)).toBe(true);
        expect(TwitchRateLimitHelper.isBelowReserve(bucket(100), now, 100, 1)).toBe(false);
        expect(TwitchRateLimitHelper.isBelowReserve(null, now, 100, 1)).toBe(false);
        expect(TwitchRateLimitHelper.isBelowReserve(bucket(0), now, 0, 1)).toBe(false);
    });

    test("the headers are read as numbers, anything else is unknown", (): void => {
        expect(TwitchRateLimitHelper.headersOf({
            "ratelimit-limit": "800",
            "ratelimit-remaining": "0",
        })).toEqual({
            limit: 800,
            remaining: 0,
        });
        expect(TwitchRateLimitHelper.headersOf({
            "ratelimit-limit": "",
            "ratelimit-remaining": "many",
        })).toEqual({
            limit: null,
            remaining: null,
        });
    });

    test("only a 429 without points left is the rate limit – the subscription limit has points left", (): void => {
        expect(TwitchRateLimitHelper.isRateLimited(tooManyRequests({"ratelimit-remaining": "0"}))).toBe(true);
        expect(TwitchRateLimitHelper.isRateLimited(tooManyRequests({"ratelimit-remaining": "799"}))).toBe(false);
        expect(TwitchRateLimitHelper.isRateLimited(new Error("boom"))).toBe(false);
    });

    test("the wait for Twitch's reset is never negative and has a ceiling", (): void => {
        const inTenSeconds: string = String(Math.floor(Date.now() / 1000) + 10);
        const reset: number = TwitchRateLimitHelper.resetWaitMs(tooManyRequests({"ratelimit-reset": inTenSeconds}), 60000);
        expect(reset).toBeGreaterThan(8000);
        expect(reset).toBeLessThanOrEqual(10000);
        expect(TwitchRateLimitHelper.resetWaitMs(tooManyRequests({"ratelimit-reset": "1"}), 60000)).toBe(0);
        expect(TwitchRateLimitHelper.resetWaitMs(tooManyRequests({"ratelimit-reset": "99999999999"}), 60000)).toBe(60000);
        expect(TwitchRateLimitHelper.resetWaitMs(tooManyRequests({}), 60000)).toBe(1000);
    });

    test("a shutdown is recognised as such, other errors are not", (): void => {
        expect(TwitchRateLimitHelper.isAborted(TwitchRateLimitHelper.abortedError())).toBe(true);
        expect(TwitchRateLimitHelper.isAborted(new MainError("OTHER", "x"))).toBe(false);
        expect(TwitchRateLimitHelper.isAborted(new Error("x"))).toBe(false);
    });
});
