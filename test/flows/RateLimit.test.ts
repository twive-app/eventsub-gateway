import {afterEach, beforeEach, describe, expect, spyOn, test, type Mock} from "bun:test";
import type {TwitchRequestPriority} from "@twitch/TwitchRateLimitHelper.ts";
import type {TwitchRateLimiter} from "@twitch/TwitchRateLimiter.ts";
import type {App} from "@twitch/app/AppStore.ts";
import {GatewayMockup} from "../mockups/GatewayMockup.ts";

const clientId: string = "gp762nuuoqcoxypju8c569th9wz7q5";
const secret: string = "client-secret";
const bot: string = "999";
let gateway: GatewayMockup;

beforeEach(async (): Promise<void> => {
    gateway = new GatewayMockup();
    gateway.twitch.registerApp(clientId, secret);
    await gateway.twitch.authorize(clientId, bot, ["user:read:chat", "user:bot"]);
    await gateway.identify(clientId, secret, bot);
});

afterEach((): void => {
    gateway.dispose();
});

/** The app with its stored token, for calls outside IDENTIFY. */
async function appWithToken(on: GatewayMockup = gateway): Promise<{app: App; accessToken: string}> {
    const app: App | null = await on.appStore.find(clientId);
    const accessToken: string | null = await on.appAuthenticator.getAppAccessToken(clientId);
    if (!app || !accessToken) throw new Error("app not set up");
    return {
        app,
        accessToken,
    };
}

describe("one bucket per app across every instance", (): void => {
    let second: GatewayMockup;

    beforeEach((): void => {
        second = new GatewayMockup({}, gateway.twitch, gateway);
    });

    afterEach((): void => {
        second.dispose();
    });

    test("both instances take from the same bucket", async (): Promise<void> => {
        const before: number = gateway.rateLimits.tokens(clientId);
        const {app, accessToken}: {app: App; accessToken: string} = await appWithToken(second);

        await second.publicSubscriptionManager.listSubscriptions(app, accessToken, {});

        expect(gateway.rateLimits.tokens(clientId)).toBeLessThan(before);
        expect(second.rateLimits).toBe(gateway.rateLimits);
    });

    test("background work leaves the reserve – an interactive call on the other instance still gets through", async (): Promise<void> => {
        // Exactly the reserve left: background work waits for every point above it.
        gateway.rateLimits.setTokens(clientId, 100);
        await gateway.twitch.authorize(clientId, "111", ["bits:read"]);
        expect(gateway.twitch.subscriptionSummary(clientId)).not.toContain("channel.cheer 111");

        const {app, accessToken}: {app: App; accessToken: string} = await appWithToken(second);
        const startedAt: number = Date.now();
        await second.publicSubscriptionManager.listSubscriptions(app, accessToken, {});
        expect(Date.now() - startedAt).toBeLessThan(50);
        expect(gateway.rateLimits.tokens(clientId)).toBeLessThan(100);

        // The grant goes through once the bucket refilled above the reserve – without a single 429.
        await gateway.waitFor((): boolean => gateway.twitch.subscriptionSummary(clientId).includes("channel.cheer 111"), 4000);
        expect(gateway.events(clientId, "SUBSCRIPTION_FAILED")).toEqual([]);
        expect(gateway.metrics.get("twitch_rate_limit_waits")).toBe(0);
        expect(gateway.metrics.get("twitch_rate_limit_throttled", {priority: "background"})).toBeGreaterThan(0);
        expect(second.metrics.get("twitch_rate_limit_throttled", {priority: "interactive"})).toBe(0);
    });
});

describe("Twitch's headers", (): void => {
    test("what the developer spends with the app token lowers the gateway's bucket", async (): Promise<void> => {
        gateway.twitch.spend(clientId, 760);
        const {app, accessToken}: {app: App; accessToken: string} = await appWithToken();

        await gateway.publicSubscriptionManager.listSubscriptions(app, accessToken, {});

        expect(gateway.rateLimits.tokens(clientId)).toBeLessThan(50);
        expect(await gateway.rateLimiter.countBelowReserve()).toBe(1);
    });

    test("a bucket size other than 800 is taken over", async (): Promise<void> => {
        gateway.twitch.rateLimitPoints = 1200;
        const {app, accessToken}: {app: App; accessToken: string} = await appWithToken();

        await gateway.publicSubscriptionManager.listSubscriptions(app, accessToken, {});

        expect(gateway.rateLimits.limit(clientId)).toBe(1200);
    });

    test("TWITCH_RATE_LIMIT_SHARE leaves the developer's part of Twitch's bucket alone", async (): Promise<void> => {
        // A restart with the share: same Twitch, fresh process and Redis.
        gateway.dispose();
        gateway = new GatewayMockup({TWITCH_RATE_LIMIT_SHARE: "0.5"}, gateway.twitch);
        await gateway.identify(clientId, secret, bot);
        // Twitch has 500 left: the developer's 400 are taken off, 100 are the gateway's.
        gateway.twitch.spend(clientId, gateway.twitch.rateLimitRemaining(clientId) - 500);
        const {app, accessToken}: {app: App; accessToken: string} = await appWithToken();

        await gateway.publicSubscriptionManager.listSubscriptions(app, accessToken, {});

        expect(gateway.rateLimits.tokens(clientId, 0.5)).toBeLessThan(100);
        expect(gateway.rateLimits.tokens(clientId, 0.5)).toBeGreaterThan(90);
    });
});

describe("without Redis", (): void => {
    test("every instance counts on its own bucket – nothing fails", async (): Promise<void> => {
        gateway.rateLimits.down = true;
        await gateway.twitch.authorize(clientId, "111", ["bits:read"]);

        await gateway.waitFor((): boolean => gateway.twitch.subscriptionSummary(clientId).includes("channel.cheer 111"));
        expect(gateway.logger.messages("warn")).toContain("Could not reach Twitch's shared request bucket, counting on this instance");
    });
});

describe("shutdown", (): void => {
    test("background work waiting for the bucket stops – no SUBSCRIPTION_FAILED, no error", async (): Promise<void> => {
        gateway.rateLimits.setTokens(clientId, 0);
        await gateway.twitch.authorize(clientId, "111", ["bits:read"]);

        gateway.rateLimiter.stop();
        await Bun.sleep(20);

        expect(gateway.twitch.subscriptionSummary(clientId)).not.toContain("channel.cheer 111");
        expect(gateway.events(clientId, "SUBSCRIPTION_FAILED")).toEqual([]);
        expect(gateway.logger.messages("error")).toEqual([]);
    });
});

describe("every caller names its priority", (): void => {
    let acquire: Mock<TwitchRateLimiter["acquire"]>;

    beforeEach((): void => {
        acquire = spyOn(gateway.rateLimiter, "acquire");
    });

    /** The priorities of the Helix calls since the last look, each once. */
    function priorities(): TwitchRequestPriority[] {
        const seen: TwitchRequestPriority[] = acquire.mock.calls.map(
            (call: Parameters<TwitchRateLimiter["acquire"]>): TwitchRequestPriority => call[1],
        );
        acquire.mockClear();
        return [...new Set<TwitchRequestPriority>(seen)].sort();
    }

    /** How many Helix calls had this priority since the last look. */
    function count(priority: TwitchRequestPriority): number {
        return acquire.mock.calls.filter((call: Parameters<TwitchRateLimiter["acquire"]>): boolean =>
            call[1] === priority,
        ).length;
    }

    test("IDENTIFY: bot check, conduit and authorization subscriptions are interactive", async (): Promise<void> => {
        const otherApp: string = "otherappuoqcoxypju8c569th9wz7q5";
        gateway.twitch.registerApp(otherApp, secret);

        await gateway.identify(otherApp, secret, "998");

        // GET /users, GET and POST /eventsub/conduits, PATCH the shard, the two authorization subscriptions.
        expect(count("interactive")).toBe(6);
        // The restore of the new conduit lists the app's subscriptions – background work.
        expect(count("background")).toBe(1);
        acquire.mockClear();

        await gateway.identify(otherApp, secret, "998");
        expect(priorities()).toEqual(["interactive"]);
    });

    test("a grant, its resync and the reconcile are background work", async (): Promise<void> => {
        await gateway.twitch.authorize(clientId, "111", ["bits:read"]);
        await gateway.waitFor((): boolean => gateway.twitch.subscriptionSummary(clientId).includes("channel.cheer 111"));
        expect(priorities()).toEqual(["background"]);

        await gateway.twitch.revokeSubscriptions(clientId, "authorization_revoked", (sub: {type: string}): boolean =>
            sub.type === "channel.cheer",
        );
        await gateway.waitFor((): boolean => gateway.twitch.subscriptionSummary(clientId).includes("channel.cheer 111"));
        expect(priorities()).toEqual(["background"]);
    });

    test("/twitch/subscriptions is interactive", async (): Promise<void> => {
        const {app, accessToken}: {app: App; accessToken: string} = await appWithToken();

        await gateway.publicSubscriptionManager.createPublicSubscription(app, accessToken, {
            type: "stream.online",
            version: "1",
            condition: {
                broadcaster_user_id: "555",
            },
        });
        await gateway.publicSubscriptionManager.listSubscriptions(app, accessToken, {});

        expect(priorities()).toEqual(["interactive"]);
    });

    test("the conduit check and its repair are background work", async (): Promise<void> => {
        gateway.appsWithSessions.add(clientId);
        gateway.twitch.deleteConduitExternally(gateway.twitch.conduitsOf(clientId)[0].id);

        await gateway.appConduitCheckService.checkConduits();

        expect(gateway.twitch.conduitsOf(clientId)).toHaveLength(1);
        expect(priorities()).toEqual(["background"]);
    });

    test("an IDENTIFY on a new conduit restores the users as background work", async (): Promise<void> => {
        await gateway.twitch.authorize(clientId, "111", ["bits:read"]);
        await gateway.waitFor((): boolean => gateway.twitch.subscriptionSummary(clientId).includes("channel.cheer 111"));
        gateway.twitch.deleteConduitExternally(gateway.twitch.conduitsOf(clientId)[0].id);
        acquire.mockClear();

        await gateway.identify(clientId, secret, bot);

        expect(gateway.twitch.subscriptionSummary(clientId)).toContain("channel.cheer 111");
        expect(priorities()).toEqual(["background", "interactive"]);
    });
});
