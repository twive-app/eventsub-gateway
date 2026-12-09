import {Autowired, Bean, Cron, ShutdownHook} from "@core/bean/BeanDecorators.ts";
import type {ConfigManager, ConfigValues} from "@core/config/ConfigManager.ts";
import type {Logger} from "@core/logging/Logger.ts";
import type {MetricsRegistry} from "@core/metrics/MetricsRegistry.ts";
import {
    TwitchRateLimitHelper,
    type TwitchRateLimitBucket,
    type TwitchRateLimitHeaders,
    type TwitchRateLimitTake,
    type TwitchRequestPriority,
} from "@twitch/TwitchRateLimitHelper.ts";
import type {TwitchRateLimitStore} from "@twitch/TwitchRateLimitStore.ts";
import type {AppStore} from "@twitch/app/AppStore.ts";

// Interactive calls wait at most this long for the bucket, then go out anyway – Twitch's own 429 decides.
const maxInteractiveWaitMs: number = 60000;
// A little randomness on every wait, so the waiters of several instances don't all ask at the same moment.
const maxJitterMs: number = 250;
// Background work that waits longer than this is logged – once per app and minute.
const slowWaitMs: number = 5000;
const slowWaitLogIntervalMs: number = 60000;
// A bucket of this process (Redis down) or a log mark that wasn't touched this long is forgotten.
const idleMs: number = 10 * 60 * 1000;

/**
 * Twitch's request bucket per app (800 points a minute, shared by every instance and the developer): before every Helix
 * call the points are taken from the bucket in Redis – or waited for. Background work leaves TWITCH_RATE_LIMIT_RESERVE
 * points for interactive calls, the gateway as a whole TWITCH_RATE_LIMIT_SHARE of the bucket. Without Redis every
 * instance counts on its own bucket. Waits end when the gateway shuts down.
 */
@Bean()
export class TwitchRateLimiter {
    @Autowired()
    private configManager!: ConfigManager;

    @Autowired()
    private twitchRateLimitStore!: TwitchRateLimitStore;

    @Autowired()
    private appStore!: AppStore;

    @Autowired()
    private logger!: Logger;

    @Autowired()
    private metricsRegistry!: MetricsRegistry;

    // The buckets of this process – only used while Redis can't be reached.
    private readonly localBuckets: Map<string, TwitchRateLimitBucket> = new Map<string, TwitchRateLimitBucket>();
    // clientId:priority → the last caller waiting for points: one waiter per app and priority asks Redis at a time, the
    // others queue behind it in arrival order.
    private readonly queues: Map<string, Promise<void>> = new Map<string, Promise<void>>();
    // clientId → when a slow background wait was last logged.
    private readonly slowWaitLogs: Map<string, number> = new Map<string, number>();
    // Running waits – woken with an error when the gateway shuts down.
    private readonly sleepers: Set<(error: Error) => void> = new Set<(error: Error) => void>();
    private stopped: boolean = false;

    /**
     * Waits until the app's bucket has `cost` points for this priority and takes them. Interactive calls wait at most a
     * minute; background calls as long as it takes. Rejects only when the gateway shuts down.
     */
    public acquire(clientId: string, priority: TwitchRequestPriority, cost: number = 1): Promise<void> {
        const key: string = `${clientId}:${priority}`;
        const turn: Promise<void> = (this.queues.get(key) ?? Promise.resolve()).then(
            (): Promise<void> => this.waitForPoints(clientId, priority, cost),
        );
        const tail: Promise<void> = turn.catch((): void => undefined);
        this.queues.set(key, tail);
        tail.then((): void => {
            if (this.queues.get(key) === tail) this.queues.delete(key);
        });
        return turn;
    }

    /**
     * After a Helix response: takes over what Twitch reported (Ratelimit-Limit, Ratelimit-Remaining) – so calls the
     * developer makes with the same token count too. Never rejects.
     */
    public async sync(clientId: string, responseHeaders: Record<string, string>): Promise<void> {
        const headers: TwitchRateLimitHeaders = TwitchRateLimitHelper.headersOf(responseHeaders);
        if (headers.limit === null && headers.remaining === null) return;

        const share: number = this.settings().share;
        try {
            await this.twitchRateLimitStore.sync(clientId, headers, share);
        } catch (error) {
            this.warnLocal(clientId, error);
            this.localBuckets.set(clientId, TwitchRateLimitHelper.sync(
                this.localBuckets.get(clientId) ?? null,
                Date.now(),
                headers,
                share,
            ));
        }
    }

    /** Waits `ms` – or rejects right away when the gateway shuts down (now or meanwhile). */
    public wait(ms: number): Promise<void> {
        if (this.stopped) return Promise.reject(TwitchRateLimitHelper.abortedError());

        return new Promise<void>((resolve: () => void, reject: (error: Error) => void): void => {
            const wake: (error: Error) => void = (error: Error): void => {
                clearTimeout(timer);
                this.sleepers.delete(wake);
                reject(error);
            };
            const timer: ReturnType<typeof setTimeout> = setTimeout((): void => {
                this.sleepers.delete(wake);
                resolve();
            }, ms);
            this.sleepers.add(wake);
        });
    }

    /** Number of apps whose bucket is below the reserve right now (/health) – the same on every instance. */
    public async countBelowReserve(): Promise<number> {
        const {reserve, share}: ConfigValues["twitch"]["rateLimit"] = this.settings();
        return await this.twitchRateLimitStore.countBelow(await this.appStore.getClientIds(), reserve, share);
    }

    /**
     * First on shutdown – before the gateway and the webhook processing wait for running work: every wait for Twitch's
     * bucket ends with an error, calls with points left still go out.
     */
    @ShutdownHook(5)
    public stop(): void {
        this.stopped = true;
        for (const wake of [...this.sleepers]) wake(TwitchRateLimitHelper.abortedError());
    }

    /** Forgets this process's buckets and log marks of apps without calls for a while. */
    // Every instance, no lock: it cleans up what this process remembers.
    @Cron("0 */5 * * * *")
    public removeIdle(): void {
        const now: number = Date.now();
        for (const [clientId, bucket] of this.localBuckets) {
            if (now - bucket.updatedAt > idleMs) this.localBuckets.delete(clientId);
        }
        for (const [clientId, loggedAt] of this.slowWaitLogs) {
            if (now - loggedAt > idleMs) this.slowWaitLogs.delete(clientId);
        }
    }

    /** Asks the bucket until it hands out the points, waiting in between; counts and logs what was waited. */
    private async waitForPoints(clientId: string, priority: TwitchRequestPriority, cost: number): Promise<void> {
        const startedAt: number = Date.now();
        let waited: boolean = false;
        try {
            for (;;) {
                const waitMs: number = await this.take(clientId, priority, cost);
                if (waitMs <= 0) return;

                let sleepMs: number = waitMs + Math.random() * Math.min(maxJitterMs, waitMs / 4);
                if (priority === "interactive") {
                    // Waited long enough – Twitch decides.
                    const leftMs: number = maxInteractiveWaitMs - (Date.now() - startedAt);
                    if (leftMs <= 0) return;
                    sleepMs = Math.min(sleepMs, leftMs);
                }

                waited = true;
                if (priority === "background") this.logSlowWait(clientId, Date.now() - startedAt + sleepMs);
                await this.wait(sleepMs);
            }
        } finally {
            if (waited) this.countWait(priority, Date.now() - startedAt);
        }
    }

    /** One try at the bucket: 0 = taken, otherwise the ms to wait – this process's own bucket while Redis is down. */
    private async take(clientId: string, priority: TwitchRequestPriority, cost: number): Promise<number> {
        const {reserve, share}: ConfigValues["twitch"]["rateLimit"] = this.settings();
        const floor: number = TwitchRateLimitHelper.floorOf(priority, reserve);
        try {
            return await this.twitchRateLimitStore.take(clientId, cost, floor, share);
        } catch (error) {
            this.warnLocal(clientId, error);
            const result: TwitchRateLimitTake = TwitchRateLimitHelper.take(
                this.localBuckets.get(clientId) ?? null,
                Date.now(),
                cost,
                floor,
                share,
            );
            this.localBuckets.set(clientId, result.bucket);
            return result.waitMs;
        }
    }

    /** Wait time and count of the waits by priority – without the app (label cardinality). */
    private countWait(priority: TwitchRequestPriority, waitedMs: number): void {
        this.metricsRegistry.increment("twitch_rate_limit_throttled", "Helix calls that waited for Twitch's request bucket, by priority", {
            priority,
        });
        this.metricsRegistry.increment("twitch_rate_limit_wait_seconds", "Seconds Helix calls waited for Twitch's request bucket, by priority", {
            priority,
        }, waitedMs / 1000);
    }

    /** Background work of an app waits longer than a few seconds – logged once per app and minute. */
    private logSlowWait(clientId: string, waitMs: number): void {
        if (waitMs < slowWaitMs) return;

        const now: number = Date.now();
        if (now - (this.slowWaitLogs.get(clientId) ?? 0) < slowWaitLogIntervalMs) return;
        this.slowWaitLogs.set(clientId, now);
        this.logger.info("HTTP", "Twitch's request bucket is low, background work waits", {
            app: clientId,
            waitMs: Math.round(waitMs),
            reserve: this.settings().reserve,
        });
    }

    /** Redis can't be reached: this instance counts on its own bucket. */
    private warnLocal(clientId: string, error: unknown): void {
        this.logger.warnThrottled("HTTP", "Could not reach Twitch's shared request bucket, counting on this instance", {
            app: clientId,
        }, error);
    }

    /** TWITCH_RATE_LIMIT_RESERVE and TWITCH_RATE_LIMIT_SHARE. */
    private settings(): ConfigValues["twitch"]["rateLimit"] {
        return this.configManager.get().twitch.rateLimit;
    }
}
