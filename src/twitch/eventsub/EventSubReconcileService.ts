import type {EventSubSubscription} from "twitch-dev-types";
import {Autowired, Bean} from "@core/bean/BeanDecorators.ts";
import type {LockService} from "@core/lock/LockService.ts";
import type {Logger} from "@core/logging/Logger.ts";
import {TwitchRateLimitHelper} from "@twitch/TwitchRateLimitHelper.ts";
import type {App, AppStore, PublicSubscription} from "@twitch/app/AppStore.ts";
import type {EventSubScopeService} from "@twitch/eventsub/EventSubScopeService.ts";
import {EventSubSubscriptionHelper} from "@twitch/eventsub/EventSubSubscriptionHelper.ts";
import type {EventSubSubscriptionManager} from "@twitch/eventsub/EventSubSubscriptionManager.ts";
import type {EventSubUserSubscriptionManager} from "@twitch/eventsub/EventSubUserSubscriptionManager.ts";

/**
 * Brings the subscriptions of an app in line after the bot or the subscription types changed: deletes what no longer
 * fits, then restores the users – one run per app at a time across every instance, as background work.
 */
@Bean()
export class EventSubReconcileService {
    @Autowired()
    private appStore!: AppStore;

    @Autowired()
    private eventSubScopeService!: EventSubScopeService;

    @Autowired()
    private eventSubSubscriptionManager!: EventSubSubscriptionManager;

    @Autowired()
    private eventSubUserSubscriptionManager!: EventSubUserSubscriptionManager;

    @Autowired()
    private lockService!: LockService;

    @Autowired()
    private logger!: Logger;

    // One reconcile per app at a time in this process; a change during a run queues exactly one more run. The app's
    // reconcile lock keeps the runs of other instances apart.
    private readonly reconcileRuns: Map<string, Promise<void>> = new Map<string, Promise<void>>();
    private readonly reconcileQueue: Map<string, string> = new Map<string, string>();

    /**
     * After the bot or the subscription types changed: deletes what no longer fits, then creates what is missing – runs
     * once per app at a time, changes meanwhile are queued; never rejects.
     */
    public reconcileSubscriptions(clientId: string, accessToken: string): Promise<void> {
        const running: Promise<void> | undefined = this.reconcileRuns.get(clientId);
        if (running) {
            this.reconcileQueue.set(clientId, accessToken);
            return running;
        }

        const run: Promise<void> = this.runReconcile(clientId, accessToken).finally((): void => {
            this.reconcileRuns.delete(clientId);
        });
        this.reconcileRuns.set(clientId, run);
        return run;
    }

    /** Repeats the reconcile until no change is queued anymore. */
    private async runReconcile(clientId: string, accessToken: string): Promise<void> {
        let next: string | undefined = accessToken;
        while (next !== undefined) {
            this.reconcileQueue.delete(clientId);
            try {
                // The token of this run – `next` changes when another one is queued meanwhile.
                const token: string = next;
                await this.lockService.run(["app", clientId, "reconcile"], (): Promise<void> =>
                    this.reconcileOnce(clientId, token),
                );
            } catch (error) {
                // The gateway shuts down – the next IDENTIFY with a change reconciles again.
                if (TwitchRateLimitHelper.isAborted(error)) return;
                this.logger.error("EVENTSUB", "Could not reconcile the subscriptions", {
                    app: clientId,
                }, error);
            }
            next = this.reconcileQueue.get(clientId);
        }
    }

    /**
     * Deletes the user subscriptions that no longer fit – bot chat subscriptions of another bot, types the app no
     * longer wants (requested public ones stay) – then creates the missing ones.
     */
    private async reconcileOnce(clientId: string, accessToken: string): Promise<void> {
        // Read fresh: the bot or the types may have changed again since the run was queued.
        const app: App | null = await this.appStore.find(clientId);
        if (!app?.conduitId) return;

        this.logger.info("EVENTSUB", "Reconciling the subscriptions", {
            app: clientId,
            botUser: app.botUserId ?? "none",
            types: app.subscriptionTypes?.length ?? "all",
        });

        const subs: EventSubSubscription[] | null = await this.eventSubSubscriptionManager.getSubscriptions(
            accessToken,
            clientId,
            {},
            "background",
        );
        if (!subs) return;
        const publicKeys: Set<string> = new Set<string>((await this.appStore.getPublicSubscriptions(clientId))
            .map((sub: PublicSubscription): string => EventSubSubscriptionHelper.subscriptionKey(sub)));

        let removed: number = 0;
        for (const sub of subs) {
            if (!EventSubSubscriptionHelper.isOnConduit(sub, app.conduitId)
                || publicKeys.has(EventSubSubscriptionHelper.subscriptionKey(sub))
            ) continue;

            const botUserId: string | null = this.eventSubScopeService.getBotUserId(sub);
            const otherBot: boolean = botUserId !== null && botUserId !== app.botUserId;
            // The authorization subscriptions have no user – they always stay.
            const unwanted: boolean = EventSubSubscriptionHelper.getConditionUserId(sub) !== null
                && !EventSubSubscriptionHelper.isWantedType(app.subscriptionTypes, sub.type);
            if ((otherBot || unwanted)
                && await this.eventSubSubscriptionManager.unsubscribe(sub, accessToken, clientId, "background")
            ) removed++;
        }

        if (removed > 0) this.logger.success("EVENTSUB", "Subscriptions that no longer fit removed", {
            app: clientId,
            count: removed,
        });

        await this.eventSubUserSubscriptionManager.restoreUserSubscriptions(app, accessToken);
    }
}
