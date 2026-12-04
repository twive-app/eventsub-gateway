// Optional REDIS_KEY_PREFIX – set once on startup by RedisClient; empty = keys start with twitch:/gateway:.
let keyPrefix: string = "";

/** A key with the configured prefix in front, e.g. "twive:twitch:apps:index". */
function withPrefix(key: string): string {
    return keyPrefix ? `${keyPrefix}:${key}` : key;
}

/**
 * Every Redis key – `cluster:*` belongs to src/core (instances, locks), `twitch:*` to src/twitch, `gateway:*` to
 * src/gateway; no key is the prefix of another.
 */
export const RedisKeys = {
    /** Sets the prefix of every key (REDIS_KEY_PREFIX) – called once before Redis is used. */
    setPrefix(prefix: string): void {
        keyPrefix = prefix;
    },

    // The instances sharing this database and their locks.
    cluster: {
        /** SET of the instances that announced themselves – gone ones stay until their leftovers are cleaned up. */
        instancesIndex(): string {
            return withPrefix("cluster:instances:index");
        },

        /** JSON sign of life of a running instance (TTL a few seconds, renewed while it runs). */
        instanceAlive(instanceId: string): string {
            return withPrefix(`cluster:instances:${instanceId}:alive`);
        },

        /** Pub/Sub channel of an instance: messages from the other instances (not a key – nothing is stored). */
        instanceInbox(instanceId: string): string {
            return withPrefix(`cluster:instances:${instanceId}:inbox`);
        },

        /** Token of the instance holding a lock (TTL, renewed while held) – name e.g. ["apps", clientId, "setup"]. */
        lock(name: string[]): string {
            return withPrefix(`cluster:locks:${name.join(":")}:lock`);
        },
    },

    // Applications, their tokens and users, webhook de-duplication.
    twitch: {
        /** SET of all client ids. */
        appsIndex(): string {
            return withPrefix("twitch:apps:index");
        },

        /** JSON record of an application (bot, subscription types, conduit, flags). */
        app(clientId: string): string {
            return withPrefix(`twitch:apps:${clientId}:app`);
        },

        /** JSON app access token with the hash of the secret (TTL = token lifetime). */
        appToken(clientId: string): string {
            return withPrefix(`twitch:apps:${clientId}:token`);
        },

        /** SET of the user ids that authorized the application. */
        appUsers(clientId: string): string {
            return withPrefix(`twitch:apps:${clientId}:users`);
        },

        /**
         * HASH of the public subscriptions an application requested (POST /twitch/subscriptions), keyed by type +
         * condition.
         */
        appPublicSubscriptions(clientId: string): string {
            return withPrefix(`twitch:apps:${clientId}:public`);
        },

        /** When a user revoked the application (TTL 1 h) – a restore that read its scopes before skips it. */
        appRevocation(clientId: string, userId: string): string {
            return withPrefix(`twitch:apps:${clientId}:revocations:${userId}`);
        },

        /** JSON subscription usage of an application at Twitch and its limit level (TTL 2 h, renewed hourly). */
        appUsage(clientId: string): string {
            return withPrefix(`twitch:apps:${clientId}:usage`);
        },

        /** Failed authentications of an address (limit key) in the current window (TTL = the window). */
        authFailures(addressKey: string): string {
            return withPrefix(`twitch:auth:${addressKey}:failures`);
        },

        /** Marker of a delivered webhook message (TTL 10 min). */
        eventSubMessage(messageId: string): string {
            return withPrefix(`twitch:eventsub:messages:${messageId}`);
        },
    },
    // Sessions, connections and per-connection limits.
    gateway: {
        /** SET of the session ids of an application. */
        sessionsIndex(clientId: string): string {
            return withPrefix(`gateway:apps:${clientId}:sessions:index`);
        },

        /** JSON record of a session (events, connection). */
        session(clientId: string, sessionId: string): string {
            return withPrefix(`gateway:apps:${clientId}:sessions:${sessionId}:session`);
        },

        /** Last sequence number of a session. */
        sessionSeq(clientId: string, sessionId: string): string {
            return withPrefix(`gateway:apps:${clientId}:sessions:${sessionId}:seq`);
        },

        /** LIST of the last dispatches of a session, replayed on RESUME. */
        sessionBuffer(clientId: string, sessionId: string): string {
            return withPrefix(`gateway:apps:${clientId}:sessions:${sessionId}:buffer`);
        },

        /** JSON record of an identified connection (last heartbeat). */
        connection(clientId: string, connectionId: string): string {
            return withPrefix(`gateway:apps:${clientId}:connections:${connectionId}`);
        },

        /** Open connections of an address (limit key) on every instance together. */
        addressConnections(addressKey: string): string {
            return withPrefix(`gateway:limits:addresses:${addressKey}:connections`);
        },

        /** HASH of an instance's share of the address counters (limit key → connections) – undone when it is gone. */
        instanceAddressConnections(instanceId: string): string {
            return withPrefix(`gateway:limits:instances:${instanceId}:addresses`);
        },

        /** JSON record of a connection that hasn't sent IDENTIFY/RESUME yet (TTL = identify timeout). */
        pendingConnection(connectionId: string): string {
            return withPrefix(`gateway:pending:${connectionId}`);
        },
    },
} as const;
