import {afterEach, beforeEach, describe, expect, test} from "bun:test";
import type {BunRequest} from "bun";
import type {App} from "@twitch/app/AppStore.ts";
import {GatewayMockup} from "../mockups/GatewayMockup.ts";

const clientId: string = "gp762nuuoqcoxypju8c569th9wz7q5";
const secret: string = "client-secret";
const bot: string = "999";
// Two gateway instances on one Redis and one Twitch – the webhooks reach the first one.
let first: GatewayMockup;
let second: GatewayMockup;

beforeEach((): void => {
    first = new GatewayMockup();
    second = new GatewayMockup({}, first.twitch, first);
    first.twitch.registerApp(clientId, secret);
});

afterEach((): void => {
    second.dispose();
    first.dispose();
});

describe("two instances on one Redis", (): void => {
    test("IDENTIFY of the same app on both at once creates one conduit, not two", async (): Promise<void> => {
        const [onFirst, onSecond]: (App | null)[] = await Promise.all([
            first.identify(clientId, secret, bot),
            second.identify(clientId, secret, bot),
        ]);

        expect(first.twitch.conduitsOf(clientId)).toHaveLength(1);
        expect(onFirst?.conduitId).toBe(first.twitch.conduitsOf(clientId)[0].id);
        expect(onSecond?.conduitId).toBe(onFirst?.conduitId ?? "");
        expect(first.twitch.count("POST /eventsub/conduits")).toBe(1);
        expect(first.locks.acquired.get(`apps:${clientId}:setup`)).toBe(2);
    });

    test("a revoke on one instance stops a restore on the other that read the scopes before", async (): Promise<void> => {
        await first.identify(clientId, secret, bot);
        await first.twitch.authorize(clientId, "111", ["bits:read"]);
        await first.waitFor((): boolean => first.twitch.subscriptionSummary(clientId).includes("channel.cheer 111"));
        // The next IDENTIFY – on the second instance – sets up a new conduit and restores every user.
        first.twitch.deleteConduitExternally(first.twitch.conduitsOf(clientId)[0].id);

        first.twitch.interruptAfter("GET /authorization/users", async (): Promise<void> => {
            // The revoke reaches the first instance's webhook while the second one restores.
            await first.twitch.revoke(clientId, "111");
            await first.waitFor(async (): Promise<boolean> =>
                !(await first.appStore.getAuthorizedUsers(clientId)).includes("111"),
            );
        });
        await second.identify(clientId, secret, bot);
        await Bun.sleep(20);

        expect(await second.appStore.getAuthorizedUsers(clientId)).not.toContain("111");
        expect(first.twitch.subscriptionSummary(clientId).filter((entry: string): boolean => entry.endsWith(" 111")))
            .toEqual([]);
    });

    test("the background jobs run on one instance only", async (): Promise<void> => {
        await first.identify(clientId, secret, bot);
        first.appsWithSessions.add(clientId);
        second.appsWithSessions.add(clientId);
        const shardChecks: number = first.twitch.count("GET /eventsub/conduits/shards");

        await Promise.all([
            first.appConduitCheckService.checkConduits(),
            second.appConduitCheckService.checkConduits(),
        ]);

        expect(first.twitch.count("GET /eventsub/conduits/shards") - shardChecks).toBe(1);
    });

    test("the hourly limit check asks Twitch on one instance; both report it, the change is logged once", async (): Promise<void> => {
        await first.identify(clientId, secret, bot);
        const app: App | null = await first.appStore.find(clientId);
        const accessToken: string | null = await first.appAuthenticator.findAppAccessToken(clientId);
        if (!app || !accessToken) throw new Error("setup failed");
        await first.publicSubscriptionManager.createPublicSubscription(app, accessToken, {
            type: "stream.online",
            version: "1",
            condition: {
                broadcaster_user_id: "12345",
            },
        });
        first.twitch.maxTotalCost = 1;
        const usageRequests: number = first.twitch.count("GET /eventsub/subscriptions");

        await Promise.all([
            first.limitService.refreshUsages(),
            second.limitService.refreshUsages(),
        ]);

        expect(first.twitch.count("GET /eventsub/subscriptions") - usageRequests).toBe(1);
        expect(await first.limitService.countNearLimit()).toBe(1);
        expect(await second.limitService.countNearLimit()).toBe(1);
        const reached: string = "Subscription limit reached, new subscriptions fail";
        expect([
            ...first.logger.messages("error"),
            ...second.logger.messages("error"),
        ].filter((message: string): boolean => message === reached)).toHaveLength(1);

        // The next run – on whichever instance – sees the level unchanged and logs nothing.
        const errors: number = second.logger.messages("error").length;
        first.locks.expireAll();
        await second.limitService.refreshUsages();
        expect(second.logger.messages("error")).toHaveLength(errors);
    });

    test("wrong secrets on both instances add up – the address is blocked on each of them", async (): Promise<void> => {
        const instance: GatewayMockup = new GatewayMockup({GATEWAY_AUTH_FAILURE_LIMIT: "3"}, first.twitch, first);
        /** GET /twitch/subscriptions with a wrong secret from one address, on one instance. */
        async function wrongSecret(gateway: GatewayMockup): Promise<number> {
            const request: BunRequest = new Request("https://api.example.com/twitch/subscriptions", {
                headers: {"Authorization": `Basic ${Buffer.from(`${clientId}:wrong`).toString("base64")}`},
            }) as BunRequest;
            const context: {remoteAddress: string} = {remoteAddress: "203.0.113.7"};
            return (await gateway.subscriptionController.getSubscriptions(request, context)).status;
        }

        expect(await wrongSecret(first)).toBe(401);
        expect(await wrongSecret(instance)).toBe(401);
        expect(await wrongSecret(first)).toBe(401);

        // Three failures together – the limit of the second instance – block it there before Twitch is asked.
        const tokenRequests: number = first.twitch.count("POST /oauth2/token");
        expect(await wrongSecret(instance)).toBe(429);
        expect(first.twitch.count("POST /oauth2/token")).toBe(tokenRequests);
        instance.dispose();
    });
});
