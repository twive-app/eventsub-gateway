import {MainError} from "@core/error/ErrorReporter.ts";
import {HttpError} from "@core/http/HttpClient.ts";

/**
 * Who waits for a Helix call: `interactive` – a client or an HTTP caller waits for the answer (IDENTIFY, RESUME,
 * /twitch/subscriptions), may use the reserve; `background` – everything else, leaves the reserve free.
 */
export type TwitchRequestPriority = "interactive" | "background";

/** Twitch's token bucket of one app (client id) as the gateway sees it – the one in Redis, or this process's own. */
export interface TwitchRateLimitBucket {
    // Points left – a fraction while the bucket refills.
    tokens: number;
    // When `tokens` was computed, in ms.
    updatedAt: number;
    // Size of Twitch's bucket (Ratelimit-Limit), refilled once per minute.
    limit: number;
}

/** What a take did: 0 = the points were taken, otherwise how long until there are enough. */
export interface TwitchRateLimitTake {
    waitMs: number;
    bucket: TwitchRateLimitBucket;
}

/** The rate limit headers of a Helix response; null where a header is missing or not a number. */
export interface TwitchRateLimitHeaders {
    limit: number | null;
    remaining: number | null;
}

// Twitch's bucket for app access tokens: 800 points, refilled evenly over a minute.
const defaultLimit: number = 800;
const refillWindowMs: number = 60000;
// The code of the error a wait throws when the gateway shuts down.
const abortedCode: string = "TWITCH_RATE_LIMIT_ABORTED";

/**
 * The token bucket math of Twitch's rate limit – TwitchRateLimitStore runs the same steps in Lua on Redis, this process
 * uses them while Redis is down. `share` (TWITCH_RATE_LIMIT_SHARE) shrinks the gateway's part: the bucket it fills is
 * `limit × share` big and refills at `limit × share` per minute, the rest stays with the developer.
 */
export class TwitchRateLimitHelper {
    /** Size of Twitch's bucket until a response says otherwise. */
    public static readonly defaultLimit: number = defaultLimit;

    /** How long the bucket needs to refill completely, in ms. */
    public static readonly refillWindowMs: number = refillWindowMs;

    /** The points a priority leaves in the bucket: background the reserve, interactive nothing. */
    public static floorOf(priority: TwitchRequestPriority, reserve: number): number {
        return priority === "background" ? reserve : 0;
    }

    /** The gateway's part of Twitch's bucket. */
    public static capacityOf(limit: number, share: number): number {
        return limit * share;
    }

    /** The bucket at `now`: refilled for the time since it was computed – a new one is full. */
    public static refill(bucket: TwitchRateLimitBucket | null, now: number, share: number): TwitchRateLimitBucket {
        const limit: number = bucket?.limit ?? defaultLimit;
        const capacity: number = TwitchRateLimitHelper.capacityOf(limit, share);
        if (!bucket) return {
            tokens: capacity,
            updatedAt: now,
            limit,
        };

        const elapsedMs: number = Math.max(0, now - bucket.updatedAt);
        return {
            tokens: Math.min(capacity, bucket.tokens + elapsedMs * capacity / refillWindowMs),
            updatedAt: Math.max(now, bucket.updatedAt),
            limit,
        };
    }

    /**
     * Takes `cost` points if `floor` points stay in the bucket, otherwise says how long until they do. A floor the
     * bucket can never keep (a reserve as big as the gateway's part) is lowered, so the work still crawls on.
     */
    public static take(
        bucket: TwitchRateLimitBucket | null,
        now: number,
        cost: number,
        floor: number,
        share: number,
    ): TwitchRateLimitTake {
        const current: TwitchRateLimitBucket = TwitchRateLimitHelper.refill(bucket, now, share);
        const capacity: number = TwitchRateLimitHelper.capacityOf(current.limit, share);
        const points: number = Math.min(cost, capacity);
        const keep: number = Math.max(0, Math.min(floor, capacity - points));

        if (current.tokens - points >= keep) return {
            waitMs: 0,
            bucket: {
                ...current,
                tokens: current.tokens - points,
            },
        };

        return {
            waitMs: Math.ceil((keep + points - current.tokens) * refillWindowMs / capacity),
            bucket: current,
        };
    }

    /**
     * After a Helix response: Twitch's size of the bucket is taken over, and the bucket never holds more than Twitch
     * says is left – minus the developer's part, so calls made with the same token elsewhere count too.
     */
    public static sync(
        bucket: TwitchRateLimitBucket | null,
        now: number,
        headers: TwitchRateLimitHeaders,
        share: number,
    ): TwitchRateLimitBucket {
        let current: TwitchRateLimitBucket = TwitchRateLimitHelper.refill(bucket, now, share);
        if (headers.limit !== null && headers.limit > 0 && headers.limit !== current.limit) current = {
            ...current,
            tokens: Math.min(current.tokens, TwitchRateLimitHelper.capacityOf(headers.limit, share)),
            limit: headers.limit,
        };
        if (headers.remaining === null) return current;

        const othersPart: number = current.limit - TwitchRateLimitHelper.capacityOf(current.limit, share);
        return {
            ...current,
            tokens: Math.max(0, Math.min(current.tokens, headers.remaining - othersPart)),
        };
    }

    /** Whether background work would have to wait now – fewer points than the reserve (as `take` lowers it). */
    public static isBelowReserve(
        bucket: TwitchRateLimitBucket | null,
        now: number,
        reserve: number,
        share: number,
    ): boolean {
        const current: TwitchRateLimitBucket = TwitchRateLimitHelper.refill(bucket, now, share);
        const capacity: number = TwitchRateLimitHelper.capacityOf(current.limit, share);
        return current.tokens < Math.max(0, Math.min(reserve, capacity - 1));
    }

    /** Ratelimit-Limit and Ratelimit-Remaining of a response (header names in lower case, as fetch gives them). */
    public static headersOf(headers: Record<string, string>): TwitchRateLimitHeaders {
        const numberOf: (value: string | undefined) => number | null = (value: string | undefined): number | null => {
            const parsed: number = Number(value);
            return value !== undefined && value !== "" && Number.isFinite(parsed) ? parsed : null;
        };
        return {
            limit: numberOf(headers["ratelimit-limit"]),
            remaining: numberOf(headers["ratelimit-remaining"]),
        };
    }

    /**
     * Whether Twitch refused a call because the app's bucket is empty – a 429 with `Ratelimit-Remaining: 0`. The
     * subscription limit also answers 429, but with points left: waiting wouldn't help there.
     */
    public static isRateLimited(error: unknown): error is HttpError {
        return error instanceof HttpError
            && error.status === 429
            && error.exchange?.responseHeaders["ratelimit-remaining"] === "0";
    }

    /** How long until Twitch refills the bucket after such a 429 (Ratelimit-Reset), at most `maxMs`. */
    public static resetWaitMs(error: HttpError, maxMs: number): number {
        const resetAt: number = Number(error.exchange?.responseHeaders["ratelimit-reset"]) * 1000;
        const waitMs: number = Number.isFinite(resetAt) && resetAt > 0 ? resetAt - Date.now() : 1000;
        return Math.min(Math.max(waitMs, 0), maxMs);
    }

    /** The error a wait for Twitch's rate limit throws when the gateway shuts down. */
    public static abortedError(): MainError {
        return new MainError(abortedCode, "Waiting for Twitch's rate limit was cancelled – the gateway shuts down");
    }

    /** Whether the work stopped because the gateway shuts down – nothing failed, nothing to report. */
    public static isAborted(error: unknown): boolean {
        return error instanceof MainError && error.name === abortedCode;
    }
}
