import {Autowired, Bean, Cron} from "@core/bean/BeanDecorators.ts";
import type {LockService} from "@core/lock/LockService.ts";
import type {LogFields, Logger} from "@core/logging/Logger.ts";
import type {TwitchClient, TwitchSubscriptionUsage} from "@twitch/TwitchClient.ts";
import {TwitchRateLimitHelper} from "@twitch/TwitchRateLimitHelper.ts";
import type {AppAuthenticator} from "@twitch/app/AppAuthenticator.ts";
import type {AppStore} from "@twitch/app/AppStore.ts";
import type {
    EventSubLimitStore,
    SubscriptionLimitLevel,
    SubscriptionUsage,
} from "@twitch/eventsub/EventSubLimitStore.ts";

// From this share of max_total_cost on, an app counts as close to its limit.
const warningRatio: number = 0.8;
// The lock of the hourly refresh stays taken a minute – an instance whose clock is a little behind skips it too.
const jobLockHoldMs: number = 60000;

/**
 * Keeps an eye on Twitch's subscription limit (max_total_cost) per application: logs and /health. The usage lives in
 * Redis, so every instance reports the same and a change of level is logged once.
 */
@Bean()
export class EventSubLimitService {
    @Autowired()
    private twitchClient!: TwitchClient;

    @Autowired()
    private appStore!: AppStore;

    @Autowired()
    private appAuthenticator!: AppAuthenticator;

    @Autowired()
    private eventSubLimitStore!: EventSubLimitStore;

    @Autowired()
    private lockService!: LockService;

    @Autowired()
    private logger!: Logger;

    /**
     * Records the usage Twitch reported (create or list response); the instance whose write changes the level logs
     * it. Never throws – a lost record is replaced by the next response or the hourly refresh.
     */
    public async record(clientId: string, usage: TwitchSubscriptionUsage): Promise<void> {
        const level: SubscriptionLimitLevel = EventSubLimitService.levelOf(usage);
        let previous: SubscriptionUsage | null;
        try {
            previous = await this.eventSubLimitStore.swap(clientId, {
                usage: {
                    total: usage.total,
                    total_cost: usage.total_cost,
                    max_total_cost: usage.max_total_cost,
                },
                level,
            });
        } catch (error) {
            return this.logger.warnThrottled("EVENTSUB", "Could not store the subscription usage", {
                app: clientId,
            }, error);
        }

        if (level === (previous?.level ?? "ok")) return;

        const fields: LogFields = {
            app: clientId,
            cost: `${usage.total_cost}/${usage.max_total_cost}`,
            subscriptions: usage.total,
        };

        if (level === "reached") this.logger.error("EVENTSUB", "Subscription limit reached, new subscriptions fail", fields);
        else if (level === "warning") this.logger.warn("EVENTSUB", "Subscription limit almost reached (≥ 80 %)", fields);
        else this.logger.info("EVENTSUB", "Below the subscription limit again", fields);
    }

    /** Number of applications at or close to their limit, for /health – the same on every instance. */
    public async countNearLimit(): Promise<number> {
        const usages: (SubscriptionUsage | null)[] = await this.eventSubLimitStore.getMany(
            await this.appStore.getClientIds(),
        );
        return usages.filter((entry: SubscriptionUsage | null): boolean => entry !== null && entry.level !== "ok").length;
    }

    /** Forgets an application (removed from Redis); never throws – without Redis the entry expires with its TTL. */
    public async forget(clientId: string): Promise<void> {
        try {
            await this.eventSubLimitStore.remove(clientId);
        } catch (error) {
            this.logger.warnThrottled("EVENTSUB", "Could not remove the subscription usage", {
                app: clientId,
            }, error);
        }
    }

    /** Hourly (half past, apart from the cleanup), once across every instance: asks Twitch for every app's usage. */
    @Cron("0 30 * * * *")
    public async refreshUsages(): Promise<void> {
        await this.lockService.tryRun(["job", "limit-check"], async (): Promise<void> => {
            for (const clientId of await this.appStore.getClientIds()) {
                try {
                    // Silently skipped without a token – an inactive app has nothing to watch.
                    const accessToken: string | null = await this.appAuthenticator.findAppAccessToken(clientId);
                    if (!accessToken) {
                        await this.forget(clientId);
                        continue;
                    }

                    await this.record(clientId, await this.twitchClient.getSubscriptionUsage({
                        accessToken,
                        clientId,
                        priority: "background",
                    }));
                } catch (error) {
                    // The gateway shuts down – the next run goes on.
                    if (TwitchRateLimitHelper.isAborted(error)) return;
                    this.logger.warnThrottled("EVENTSUB", "Could not check the subscription limit", {
                        app: clientId,
                    }, error);
                }
            }
        }, jobLockHoldMs);
    }

    /** ok, warning (≥ 80 %) or reached (100 %). */
    private static levelOf(usage: TwitchSubscriptionUsage): SubscriptionLimitLevel {
        if (usage.max_total_cost <= 0) return "ok";
        if (usage.total_cost >= usage.max_total_cost) return "reached";
        return usage.total_cost >= usage.max_total_cost * warningRatio ? "warning" : "ok";
    }
}
