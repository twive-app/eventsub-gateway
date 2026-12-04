import {beforeEach, describe, expect, test} from "bun:test";
import {EventSubLimitStore, type SubscriptionUsage} from "@twitch/eventsub/EventSubLimitStore.ts";
import {provideBean} from "../../../helpers.ts";
import {RedisClientMockup} from "../../../mockups/RedisClientMockup.ts";

const warning: SubscriptionUsage = {
    usage: {
        total: 8,
        total_cost: 8,
        max_total_cost: 10,
    },
    level: "warning",
};

let store: EventSubLimitStore;

beforeEach((): void => {
    provideBean("redisClient", new RedisClientMockup());
    store = new EventSubLimitStore();
});

describe("EventSubLimitStore", (): void => {
    test("swap returns the usage it replaced – null the first time", async (): Promise<void> => {
        const reached: SubscriptionUsage = {
            ...warning,
            level: "reached",
        };

        expect(await store.swap("a", warning)).toBeNull();
        expect(await store.swap("a", reached)).toEqual(warning);
        expect(await store.getMany(["a"])).toEqual([reached]);
    });

    test("getMany keeps the order and has null for apps without a usage", async (): Promise<void> => {
        await store.swap("b", warning);

        expect(await store.getMany(["a", "b"])).toEqual([null, warning]);
        expect(await store.getMany([])).toEqual([]);
    });

    test("remove forgets the usage of one app", async (): Promise<void> => {
        await store.swap("a", warning);
        await store.swap("b", warning);
        await store.remove("a");

        expect(await store.getMany(["a", "b"])).toEqual([null, warning]);
    });
});
