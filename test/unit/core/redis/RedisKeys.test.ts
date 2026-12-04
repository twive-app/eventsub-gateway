import {beforeEach, expect, test} from "bun:test";
import {RedisKeys} from "@core/redis/RedisKeys.ts";

// Another test file may have left a prefix behind.
beforeEach((): void => {
    RedisKeys.setPrefix("");
});

test("keys start with cluster:, twitch: and gateway: without a prefix", (): void => {
    expect(RedisKeys.cluster.instanceAlive("i1")).toBe("cluster:instances:i1:alive");
    expect(RedisKeys.cluster.instanceInbox("i1")).toBe("cluster:instances:i1:inbox");
    expect(RedisKeys.cluster.lock(["apps", "abc", "setup"])).toBe("cluster:locks:apps:abc:setup:lock");
    expect(RedisKeys.twitch.app("abc")).toBe("twitch:apps:abc:app");
    expect(RedisKeys.gateway.session("abc", "s1")).toBe("gateway:apps:abc:sessions:s1:session");
});

test("REDIS_KEY_PREFIX goes in front of every key", (): void => {
    RedisKeys.setPrefix("twive:prod");
    expect(RedisKeys.twitch.appsIndex()).toBe("twive:prod:twitch:apps:index");
    expect(RedisKeys.twitch.appPublicSubscriptions("abc")).toBe("twive:prod:twitch:apps:abc:public");
    expect(RedisKeys.gateway.pendingConnection("c1")).toBe("twive:prod:gateway:pending:c1");
});

test("no key is the prefix of another key of the same app", (): void => {
    const keys: string[] = [
        RedisKeys.twitch.app("abc"),
        RedisKeys.twitch.appToken("abc"),
        RedisKeys.twitch.appUsers("abc"),
        RedisKeys.twitch.appPublicSubscriptions("abc"),
        RedisKeys.twitch.appUsage("abc"),
        RedisKeys.twitch.appRevocation("abc", "11"),
        RedisKeys.twitch.appRevocation("abc", "111"),
        RedisKeys.cluster.instancesIndex(),
        RedisKeys.cluster.instanceAlive("i1"),
        RedisKeys.cluster.instanceInbox("i1"),
        RedisKeys.cluster.lock(["apps", "abc", "setup"]),
        RedisKeys.cluster.lock(["apps", "abc", "users", "11"]),
        RedisKeys.cluster.lock(["apps", "abc", "users", "111"]),
        RedisKeys.gateway.sessionsIndex("abc"),
        RedisKeys.gateway.session("abc", "s1"),
        RedisKeys.gateway.sessionSeq("abc", "s1"),
        RedisKeys.gateway.sessionBuffer("abc", "s1"),
        RedisKeys.gateway.connection("abc", "c1"),
        RedisKeys.gateway.addressConnections("203.0.113.5"),
        RedisKeys.gateway.instanceAddressConnections("i1"),
        RedisKeys.twitch.authFailures("203.0.113.5"),
    ];
    for (const key of keys) {
        for (const other of keys) {
            if (key !== other) expect(other.startsWith(`${key}:`)).toBe(false);
        }
    }
});
