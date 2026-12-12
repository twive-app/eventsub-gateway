// Optional REDIS_KEY_PREFIX – set once on startup by RedisClient; empty = keys start with app:, instance: and so on.
let keyPrefix: string = "";

/** A key with the configured prefix in front, e.g. "twive:app:abc". */
function withPrefix(key: string): string {
    return keyPrefix ? `${keyPrefix}:${key}` : key;
}

/**
 * An IPv6 limit key with `-` instead of `:` (2001:db8:1:2::/64 → 2001-db8-1-2--/64) – `:` separates the parts of a
 * key, and Redis tools show every part as a folder. IPv6 has no `-`, so the key stays unique.
 */
function addressPart(addressKey: string): string {
    return addressKey.replaceAll(":", "-");
}

/**
 * Every Redis key and channel, by what it holds: `<entity>:<id>` for a record, `<entity>:<id>:<part>` for what belongs
 * to it, plural names (`apps`, `instances`) for the SETs that list them – Redis is never scanned. The table with types,
 * TTLs and owners is on https://docs.twive.app/eventsub-gateway/configuration/redis#keys.
 */
export const RedisKeys = {
    /** Sets the prefix of every key (REDIS_KEY_PREFIX) – called once before Redis is used. */
    setPrefix(prefix: string): void {
        keyPrefix = prefix;
    },
    // The data itself.
    meta: {
        /** The cluster protocol the data was written with – an instance with another one doesn't start. */
        protocol(): string {
            return withPrefix("meta:protocol");
        },
    },
    // The instances sharing this database.
    instances: {
        /** SET of the instances that announced themselves – gone ones stay until their leftovers are cleaned up. */
        index(): string {
            return withPrefix("instances");
        },
        /** JSON sign of life of a running instance (TTL a few seconds, renewed while it runs). */
        alive(instanceId: string): string {
            return withPrefix(`instance:${instanceId}`);
        },
        /** Pub/Sub channel of an instance: messages from the other instances (not a key – nothing is stored). */
        inbox(instanceId: string): string {
            return withPrefix(`instance:${instanceId}:inbox`);
        },
        /** HASH of an instance's share of the address counters (limit key → connections) – undone when it is gone. */
        connections(instanceId: string): string {
            return withPrefix(`instance:${instanceId}:connections`);
        },
    },
    /** Token of the instance holding a lock (TTL, renewed while held) – name e.g. ["app", clientId, "setup"]. */
    lock(name: string[]): string {
        return withPrefix(`lock:${name.join(":")}`);
    },
    // Applications and everything that belongs to one: token, users, subscriptions, sessions, connections.
    apps: {
        /** SET of all client ids. */
        index(): string {
            return withPrefix("apps");
        },
        /** JSON record of an application (bot, subscription types, conduit, flags). */
        record(clientId: string): string {
            return withPrefix(`app:${clientId}`);
        },
        /** JSON app access token with the hash of the secret (TTL = token lifetime). */
        token(clientId: string): string {
            return withPrefix(`app:${clientId}:token`);
        },
        /** SET of the user ids that authorized the application. */
        users(clientId: string): string {
            return withPrefix(`app:${clientId}:users`);
        },
        /** When a user revoked the application (TTL 1 h) – a restore that read its scopes before skips it. */
        revocation(clientId: string, userId: string): string {
            return withPrefix(`app:${clientId}:revocation:${userId}`);
        },
        /** HASH of the public subscriptions it requested (POST /twitch/subscriptions), by type + condition. */
        subscriptions(clientId: string): string {
            return withPrefix(`app:${clientId}:subscriptions`);
        },
        /** JSON subscription usage of the application at Twitch and its limit level (TTL 2 h, renewed hourly). */
        usage(clientId: string): string {
            return withPrefix(`app:${clientId}:usage`);
        },
        /** HASH of Twitch's request bucket of the application (TTL 10 min) – shared by every instance. */
        rateLimit(clientId: string): string {
            return withPrefix(`app:${clientId}:rate-limit`);
        },
        /** SET of the session ids of the application. */
        sessions(clientId: string): string {
            return withPrefix(`app:${clientId}:sessions`);
        },
        /** JSON record of a session (events, connection). */
        session(clientId: string, sessionId: string): string {
            return withPrefix(`app:${clientId}:session:${sessionId}`);
        },
        /** Last sequence number of a session. */
        sessionSeq(clientId: string, sessionId: string): string {
            return withPrefix(`app:${clientId}:session:${sessionId}:seq`);
        },
        /** LIST of the last dispatches of a session, replayed on RESUME. */
        sessionBuffer(clientId: string, sessionId: string): string {
            return withPrefix(`app:${clientId}:session:${sessionId}:buffer`);
        },
        /** JSON record of an identified connection (last heartbeat). */
        connection(clientId: string, connectionId: string): string {
            return withPrefix(`app:${clientId}:connection:${connectionId}`);
        },
    },
    /** JSON record of a connection that hasn't sent IDENTIFY/RESUME yet (TTL = identify timeout) – no app known yet. */
    pendingConnection(connectionId: string): string {
        return withPrefix(`pending-connection:${connectionId}`);
    },
    // Per-address limits on every instance together; the key is an IPv4 address or an IPv6 prefix.
    addresses: {
        /** Open connections of an address. */
        connections(addressKey: string): string {
            return withPrefix(`address:${addressPart(addressKey)}:connections`);
        },
        /** Failed authentications of an address in the current window (TTL = the window). */
        authFailures(addressKey: string): string {
            return withPrefix(`address:${addressPart(addressKey)}:auth-failures`);
        },
    },
    // Twitch's webhook.
    eventsub: {
        /** Marker of a delivered webhook message (TTL 10 min) – a retry of the same message is dropped. */
        message(messageId: string): string {
            return withPrefix(`eventsub:message:${messageId}`);
        },
    },
} as const;
