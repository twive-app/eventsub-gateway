import {spyOn, type Mock} from "bun:test";
import type {BunRequest} from "bun";
import {BeanManager} from "@core/bean/BeanManager.ts";
import type {ConfigValues} from "@core/config/ConfigManager.ts";
import {HttpClient} from "@core/http/HttpClient.ts";
import {LockService} from "@core/lock/LockService.ts";
import {MetricsRegistry} from "@core/metrics/MetricsRegistry.ts";
import {ProxyService} from "@core/proxy/ProxyService.ts";
import {ConnectionLimitManager} from "@gateway/connection/ConnectionLimitManager.ts";
import {ConnectionLimitStore} from "@gateway/connection/ConnectionLimitStore.ts";
import {AppAuthFailureLimiter} from "@twitch/app/AppAuthFailureLimiter.ts";
import {TwitchClient} from "@twitch/TwitchClient.ts";
import {TwitchRateLimiter} from "@twitch/TwitchRateLimiter.ts";
import {AppAuthenticator, type AppCredentialsResult} from "@twitch/app/AppAuthenticator.ts";
import {AppCleanupService} from "@twitch/app/AppCleanupService.ts";
import {AppBotUserService, type BotUserUpdate} from "@twitch/app/AppBotUserService.ts";
import {AppConduitCheckService} from "@twitch/app/AppConduitCheckService.ts";
import {AppSetupService} from "@twitch/app/AppSetupService.ts";
import {AppStore, type App} from "@twitch/app/AppStore.ts";
import {EventSubConduitManager} from "@twitch/eventsub/EventSubConduitManager.ts";
import {EventSubLimitService} from "@twitch/eventsub/EventSubLimitService.ts";
import {EventSubLimitStore} from "@twitch/eventsub/EventSubLimitStore.ts";
import {EventSubMessageHandler} from "@twitch/eventsub/EventSubMessageHandler.ts";
import {EventSubPublicSubscriptionManager} from "@twitch/eventsub/EventSubPublicSubscriptionManager.ts";
import {EventSubReconcileService} from "@twitch/eventsub/EventSubReconcileService.ts";
import {EventSubScopeService} from "@twitch/eventsub/EventSubScopeService.ts";
import {EventSubSubscriptionController} from "@twitch/eventsub/EventSubSubscriptionController.ts";
import {EventSubSubscriptionManager} from "@twitch/eventsub/EventSubSubscriptionManager.ts";
import {EventSubUserSubscriptionManager} from "@twitch/eventsub/EventSubUserSubscriptionManager.ts";
import {EventSubWebhookController} from "@twitch/eventsub/EventSubWebhookController.ts";
import {EventSubWebhookStore} from "@twitch/eventsub/EventSubWebhookStore.ts";
import {loadConfig, provideBean} from "../helpers.ts";
import {AppAuthFailureStoreMockup} from "./AppAuthFailureStoreMockup.ts";
import {ConfigManagerMockup} from "./ConfigManagerMockup.ts";
import {LockStoreMockup} from "./LockStoreMockup.ts";
import {LoggerMockup} from "./LoggerMockup.ts";
import {RedisClientMockup} from "./RedisClientMockup.ts";
import {TwitchMockup} from "./TwitchMockup.ts";
import {TwitchRateLimitStoreMockup} from "./TwitchRateLimitStoreMockup.ts";

/** An event the gateway handed to the sessions of an app. */
export interface Dispatched {
    app: string;
    event: string;
    data: unknown;
}

/**
 * Everything of the gateway that talks to Twitch, wired with fresh beans against a TwitchMockup: real HTTP client,
 * Twitch client, conduit and subscription managers, webhook controller and message handler. Stand-ins only where
 * Redis or sockets would be needed: the stores use RedisClientMockup, locks LockStoreMockup, Twitch's request buckets
 * TwitchRateLimitStoreMockup, dispatches are recorded, sessions are a set. A second GatewayMockup that shares the
 * first one's Redis, locks, buckets and Twitch is a second instance.
 */
export class GatewayMockup {
    public readonly twitch: TwitchMockup;
    public readonly logger: LoggerMockup = new LoggerMockup();
    public readonly redis: RedisClientMockup;
    public readonly locks: LockStoreMockup;
    // Failed authentications per address – shared like Redis.
    public readonly authFailures: AppAuthFailureStoreMockup;
    // Twitch's request bucket per app – shared like Redis.
    public readonly rateLimits: TwitchRateLimitStoreMockup;
    public readonly instanceId: string = crypto.randomUUID();
    public readonly dispatched: Dispatched[] = [];
    // Apps with a connected or resumable session (for the inactivity cleanup).
    public readonly appsWithSessions: Set<string> = new Set<string>();

    public readonly appStore: AppStore = new AppStore();
    public readonly appAuthenticator: AppAuthenticator = new AppAuthenticator();
    public readonly metrics: MetricsRegistry = new MetricsRegistry();
    public readonly rateLimiter: TwitchRateLimiter = new TwitchRateLimiter();
    public readonly appBotUserService: AppBotUserService = new AppBotUserService();
    public readonly appSetupService: AppSetupService = new AppSetupService();
    public readonly appConduitCheckService: AppConduitCheckService = new AppConduitCheckService();
    public readonly appCleanupService: AppCleanupService = new AppCleanupService();
    public readonly subscriptionManager: EventSubSubscriptionManager = new EventSubSubscriptionManager();
    public readonly userSubscriptionManager: EventSubUserSubscriptionManager = new EventSubUserSubscriptionManager();
    public readonly publicSubscriptionManager: EventSubPublicSubscriptionManager =
        new EventSubPublicSubscriptionManager();
    public readonly limitService: EventSubLimitService = new EventSubLimitService();
    public readonly webhookController: EventSubWebhookController = new EventSubWebhookController();
    public readonly subscriptionController: EventSubSubscriptionController = new EventSubSubscriptionController();

    // Only the first instance replaces fetch – a second one that shares its Twitch uses the same spy.
    private readonly fetchSpy: Mock<typeof fetch> | null;

    /**
     * `twitch` of an earlier GatewayMockup simulates a restart: same Twitch, fresh process and an empty Redis.
     * `sharedWith` is a second instance running at the same time: same Twitch, Redis and locks, its own beans – the
     * webhooks keep going to the first one.
     */
    public constructor(
        env: Record<string, string | undefined> = {},
        twitch: TwitchMockup = new TwitchMockup(),
        sharedWith?: GatewayMockup,
    ) {
        this.twitch = sharedWith?.twitch ?? twitch;
        this.redis = sharedWith?.redis ?? new RedisClientMockup();
        this.locks = sharedWith?.locks ?? new LockStoreMockup();
        this.authFailures = sharedWith?.authFailures ?? new AppAuthFailureStoreMockup();
        this.rateLimits = sharedWith?.rateLimits ?? new TwitchRateLimitStoreMockup();
        const config: ConfigValues = loadConfig(env);
        const beans: Record<string, object> = {
            configManager: new ConfigManagerMockup(config),
            logger: this.logger,
            metricsRegistry: this.metrics,
            redisClient: this.redis,
            httpClient: new HttpClient(),
            proxyService: new ProxyService(),
            connectionLimitManager: new ConnectionLimitManager(),
            connectionLimitStore: new ConnectionLimitStore(),
            appAuthFailureStore: this.authFailures,
            appAuthFailureLimiter: new AppAuthFailureLimiter(),
            twitchClient: new TwitchClient(),
            twitchRateLimiter: this.rateLimiter,
            twitchRateLimitStore: this.rateLimits,
            appStore: this.appStore,
            appAuthenticator: this.appAuthenticator,
            appBotUserService: this.appBotUserService,
            appSetupService: this.appSetupService,
            appConduitCheckService: this.appConduitCheckService,
            eventSubWebhookStore: new EventSubWebhookStore(),
            eventSubScopeService: new EventSubScopeService(),
            eventSubLimitService: this.limitService,
            eventSubLimitStore: new EventSubLimitStore(),
            eventSubConduitManager: new EventSubConduitManager(),
            eventSubSubscriptionManager: this.subscriptionManager,
            eventSubUserSubscriptionManager: this.userSubscriptionManager,
            eventSubReconcileService: new EventSubReconcileService(),
            eventSubPublicSubscriptionManager: this.publicSubscriptionManager,
            eventSubMessageHandler: new EventSubMessageHandler(),
            // Registered too, so their beans are this instance's – not those of an instance created later.
            eventSubWebhookController: this.webhookController,
            eventSubSubscriptionController: this.subscriptionController,
            lockStore: this.locks,
            lockService: new LockService(),
            instanceManager: {instanceId: this.instanceId},
            sessionDispatcher: {
                dispatch: (app: string, event: string, data: unknown): void => {
                    this.dispatched.push({app, event, data});
                },
            },
            sessionStore: {hasSessions: async (app: string): Promise<boolean> => this.appsWithSessions.has(app)},
        };
        // Every bean resolves its @Autowired fields on first access – so all of them are registered before any use.
        for (const [token, bean] of Object.entries(beans)) provideBean(token, bean);
        // Resolved right away, so these beans keep this set even when a second instance registers its own.
        for (const [token, bean] of Object.entries(beans)) BeanManager.triggerGetters(token, bean);

        if (sharedWith) {
            this.fetchSpy = null;
            return;
        }
        this.twitch.deliverTo((request: Request): Promise<Response> =>
            this.webhookController.handleCallback(request as BunRequest),
        );
        this.fetchSpy = spyOn(globalThis, "fetch").mockImplementation(this.twitch.fetch as typeof fetch);
    }

    /**
     * The Twitch part of an IDENTIFY: check the credentials, store the bot user and subscription types, set up the app.
     */
    public async identify(
        clientId: string,
        clientSecret: string,
        botUserId?: string | null,
        subscriptionTypes?: string[] | null,
    ): Promise<App | null> {
        const result: AppCredentialsResult = await this.appAuthenticator.getCredentials(clientId, clientSecret);
        if (result.status !== "valid") throw new Error(`IDENTIFY failed: ${result.status}`);

        const botUser: BotUserUpdate | null = await this.appBotUserService.updateBotUser(
            clientId,
            botUserId,
            result.credentials.accessToken,
        );
        if (!botUser) throw new Error("IDENTIFY failed: unknown botUserId");
        const typesChanged: boolean = await this.appSetupService.updateSubscriptionTypes(clientId, subscriptionTypes);
        return await this.appSetupService.setupApplication(clientId, result.credentials, botUser, typesChanged);
    }

    /** Events dispatched to an app, by name. */
    public events(app: string, event?: string): Dispatched[] {
        return this.dispatched.filter((entry: Dispatched): boolean =>
            entry.app === app && (!event || entry.event === event),
        );
    }

    /** Waits until the background work after a webhook (grant, revoke, reconcile) reached a state. */
    public async waitFor(condition: () => boolean | Promise<boolean>, timeoutMs: number = 2000): Promise<void> {
        const until: number = Date.now() + timeoutMs;
        while (!await condition()) {
            if (Date.now() > until) throw new Error("waitFor timed out");
            await Bun.sleep(5);
        }
    }

    /** Puts the real fetch back (the first instance does) and ends the waits for Twitch's rate limit. */
    public dispose(): void {
        this.rateLimiter.stop();
        this.fetchSpy?.mockRestore();
    }
}
