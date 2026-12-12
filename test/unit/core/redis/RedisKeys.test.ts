import {beforeEach, expect, test} from "bun:test";
import {RedisKeys} from "@core/redis/RedisKeys.ts";

// Another test file may have left a prefix behind.
beforeEach((): void => {
    RedisKeys.setPrefix("");
});

// Every key of the schema with sample ids – the table on docs.twive.app (configuration/redis → Keys) lists the same.
function everyKey(): string[] {
    return [
        RedisKeys.meta.protocol(),
        RedisKeys.instances.index(),
        RedisKeys.instances.alive("i1"),
        RedisKeys.instances.inbox("i1"),
        RedisKeys.instances.connections("i1"),
        RedisKeys.lock(["app", "abc", "setup"]),
        RedisKeys.lock(["job", "cleanup"]),
        RedisKeys.apps.index(),
        RedisKeys.apps.record("abc"),
        RedisKeys.apps.token("abc"),
        RedisKeys.apps.users("abc"),
        RedisKeys.apps.revocation("abc", "11"),
        RedisKeys.apps.subscriptions("abc"),
        RedisKeys.apps.usage("abc"),
        RedisKeys.apps.rateLimit("abc"),
        RedisKeys.apps.sessions("abc"),
        RedisKeys.apps.session("abc", "s1"),
        RedisKeys.apps.sessionSeq("abc", "s1"),
        RedisKeys.apps.sessionBuffer("abc", "s1"),
        RedisKeys.apps.connection("abc", "c1"),
        RedisKeys.pendingConnection("c1"),
        RedisKeys.addresses.connections("203.0.113.5"),
        RedisKeys.addresses.authFailures("203.0.113.5"),
        RedisKeys.eventsub.message("m1"),
    ];
}

test("a record is <entity>:<id>, what belongs to it <entity>:<id>:<part>", (): void => {
    expect(RedisKeys.meta.protocol()).toBe("meta:protocol");
    expect(RedisKeys.instances.index()).toBe("instances");
    expect(RedisKeys.instances.alive("i1")).toBe("instance:i1");
    expect(RedisKeys.instances.inbox("i1")).toBe("instance:i1:inbox");
    expect(RedisKeys.instances.connections("i1")).toBe("instance:i1:connections");
    expect(RedisKeys.lock(["app", "abc", "setup"])).toBe("lock:app:abc:setup");
    expect(RedisKeys.apps.index()).toBe("apps");
    expect(RedisKeys.apps.record("abc")).toBe("app:abc");
    expect(RedisKeys.apps.token("abc")).toBe("app:abc:token");
    expect(RedisKeys.apps.revocation("abc", "11")).toBe("app:abc:revocation:11");
    expect(RedisKeys.apps.subscriptions("abc")).toBe("app:abc:subscriptions");
    expect(RedisKeys.apps.rateLimit("abc")).toBe("app:abc:rate-limit");
    expect(RedisKeys.apps.sessions("abc")).toBe("app:abc:sessions");
    expect(RedisKeys.apps.session("abc", "s1")).toBe("app:abc:session:s1");
    expect(RedisKeys.apps.sessionBuffer("abc", "s1")).toBe("app:abc:session:s1:buffer");
    expect(RedisKeys.apps.connection("abc", "c1")).toBe("app:abc:connection:c1");
    expect(RedisKeys.pendingConnection("c1")).toBe("pending-connection:c1");
    expect(RedisKeys.addresses.connections("203.0.113.5")).toBe("address:203.0.113.5:connections");
    expect(RedisKeys.addresses.authFailures("203.0.113.5")).toBe("address:203.0.113.5:auth-failures");
    expect(RedisKeys.eventsub.message("m1")).toBe("eventsub:message:m1");
});

test("REDIS_KEY_PREFIX goes in front of every key", (): void => {
    RedisKeys.setPrefix("twive:prod");
    for (const key of everyKey()) expect(key.startsWith("twive:prod:")).toBe(true);
    expect(RedisKeys.apps.record("abc")).toBe("twive:prod:app:abc");
});

test("an IPv6 prefix becomes one part of the key – its : would split it into folders", (): void => {
    expect(RedisKeys.addresses.connections("2001:db8:1:2::/64")).toBe("address:2001-db8-1-2--/64:connections");
    expect(RedisKeys.addresses.authFailures("::1")).toBe("address:--1:auth-failures");
});

test("every key is different, and the ids are the only parts that change", (): void => {
    const keys: string[] = everyKey();
    expect(new Set<string>(keys).size).toBe(keys.length);
    for (const key of keys) expect(key).toMatch(/^[a-z-]+(:[a-z0-9.-]+)*$/);
});
