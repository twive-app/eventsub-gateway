import {describe, expect, test} from "bun:test";
import {EventSubSubscriptionHelper} from "@twitch/eventsub/EventSubSubscriptionHelper.ts";

describe("EventSubSubscriptionHelper", (): void => {
    test("subscriptionKey ignores the order and empty condition fields", (): void => {
        const a: string = EventSubSubscriptionHelper.subscriptionKey({type: "channel.chat.message", version: "1", condition: {broadcaster_user_id: "1", user_id: "2"}});
        const b: string = EventSubSubscriptionHelper.subscriptionKey({type: "channel.chat.message", version: "1", condition: {user_id: "2", broadcaster_user_id: "1", moderator_user_id: ""}});
        const otherVersion: string = EventSubSubscriptionHelper.subscriptionKey({type: "channel.chat.message", version: "2", condition: {broadcaster_user_id: "1", user_id: "2"}});

        expect(a).toBe(b);
        expect(a).not.toBe(otherVersion);
    });

    test("getConditionUserId finds the user, never one of the app-wide authorization subscriptions", (): void => {
        expect(EventSubSubscriptionHelper.getConditionUserId({type: "channel.follow", condition: {broadcaster_user_id: "1", moderator_user_id: "2"}})).toBe("1");
        expect(EventSubSubscriptionHelper.getConditionUserId({type: "channel.raid", condition: {to_broadcaster_user_id: "3"}})).toBe("3");
        expect(EventSubSubscriptionHelper.getConditionUserId({type: "user.update", condition: {user_id: "4"}})).toBe("4");
        expect(EventSubSubscriptionHelper.getConditionUserId({type: "user.authorization.grant", condition: {client_id: "abc"}})).toBeNull();
    });

    test("hasConditionUser finds the user in any condition field, like Twitch's user_id filter", (): void => {
        const chat: {condition: object} = {
            condition: {
                broadcaster_user_id: "1",
                user_id: "2",
            },
        };

        expect(EventSubSubscriptionHelper.hasConditionUser(chat, "1")).toBe(true);
        expect(EventSubSubscriptionHelper.hasConditionUser(chat, "2")).toBe(true);
        expect(EventSubSubscriptionHelper.hasConditionUser(chat, "3")).toBe(false);
    });

    test("isOnConduit only matches the given conduit", (): void => {
        const sub: {transport: object} = {transport: EventSubSubscriptionHelper.conduitTransport("conduit-1")};

        expect(EventSubSubscriptionHelper.isOnConduit(sub, "conduit-1")).toBe(true);
        expect(EventSubSubscriptionHelper.isOnConduit(sub, "conduit-2")).toBe(false);
        expect(EventSubSubscriptionHelper.isOnConduit(sub, null)).toBe(false);
        expect(EventSubSubscriptionHelper.isOnConduit({transport: {method: "webhook", callback: "https://example.com"}}, "conduit-1")).toBe(false);
    });

    test("getRoutingUserId: the channel of the condition, the user of an authorization event, null without one", (): void => {
        expect(EventSubSubscriptionHelper.getRoutingUserId({type: "channel.follow", condition: {broadcaster_user_id: "1", moderator_user_id: "2"}})).toBe("1");
        expect(EventSubSubscriptionHelper.getRoutingUserId({type: "user.update", condition: {user_id: "3"}})).toBe("3");
        // A raid has both channels in the event – the condition says which one was subscribed.
        expect(EventSubSubscriptionHelper.getRoutingUserId({type: "channel.raid", condition: {from_broadcaster_user_id: "", to_broadcaster_user_id: "4"}})).toBe("4");
        expect(EventSubSubscriptionHelper.getRoutingUserId({type: "channel.raid", condition: {from_broadcaster_user_id: "5", to_broadcaster_user_id: ""}})).toBe("5");
        expect(EventSubSubscriptionHelper.getRoutingUserId({type: "user.authorization.grant", condition: {client_id: "abc"}}, {user_id: "6"})).toBe("6");
        expect(EventSubSubscriptionHelper.getRoutingUserId({type: "user.authorization.revoke", condition: {client_id: "abc"}})).toBeNull();
        expect(EventSubSubscriptionHelper.getRoutingUserId({type: "drop.entitlement.grant", condition: {organization_id: "org"}})).toBeNull();
    });
});
