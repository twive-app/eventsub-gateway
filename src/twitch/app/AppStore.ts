import z from "zod";
import {Autowired, Bean} from "@core/bean/BeanDecorators.ts";
import {MainError} from "@core/error/ErrorReporter.ts";
import type {RedisClient} from "@core/redis/RedisClient.ts";
import {RedisKeys} from "@core/redis/RedisKeys.ts";

// The stored application – defaults fill fields that older records don't have yet.
const appSchema = z.object({
    clientId: z.string(),
    botUserId: z.string().nullable().default(null),
    subscriptionTypes: z.array(z.string()).nullable().default(null),
    conduitId: z.string().nullable(),
    hasAuthorizationSubscriptions: z.boolean().default(false),
    lastActiveAt: z.number().nullable().default(null),
    createdAt: z.number(),
    updatedAt: z.number(),
});

/** An application (Twitch client id) the gateway manages: bot user, subscription types, conduit and setup state. */
export interface App {
    clientId: string;
    botUserId: string | null;
    // The EventSub types created for authorized users (subscriptionTypes of IDENTIFY), null = all the scopes allow.
    subscriptionTypes: string[] | null;
    conduitId: string | null;
    hasAuthorizationSubscriptions: boolean;
    // Last IDENTIFY or hourly check with a session – null for records from before this field.
    lastActiveAt: number | null;
    createdAt: number;
    updatedAt: number;
}

/** Fields of an application that may change. */
type AppPatch = Partial<Pick<App, "botUserId" | "subscriptionTypes" | "conduitId" | "hasAuthorizationSubscriptions" | "lastActiveAt">>;

// Deletes every key of an app inactive since before ARGV[1] – unless an IDENTIFY changed lastActiveAt meanwhile.
const removeInactiveScript: string = `
local raw = redis.call("GET", KEYS[1])
if not raw then return false end
local app = cjson.decode(raw)
local lastActiveAt = app.lastActiveAt
if lastActiveAt == nil or lastActiveAt == cjson.null then lastActiveAt = app.updatedAt end
if tonumber(lastActiveAt) > tonumber(ARGV[1]) then return false end
redis.call("DEL", KEYS[1], KEYS[2], KEYS[3], KEYS[5])
redis.call("SREM", KEYS[4], ARGV[2])
return raw
`;

const publicSubscriptionSchema = z.object({
    type: z.string(),
    version: z.string(),
    condition: z.record(z.string(), z.string()),
    createdAt: z.number(),
});

/** A subscription an app requested for any channel (no authorization needed) – recreated on every new conduit. */
export type PublicSubscription = z.infer<typeof publicSubscriptionSchema>;

const revokedAtSchema = z.number();

const appTokenSchema = z.object({
    secretHash: z.string(),
    accessToken: z.string(),
    expiresAt: z.number(),
});

/** Cached app access token with the hash of the secret it was requested with. */
export type AppToken = z.infer<typeof appTokenSchema>;

/**
 * Owns the Twitch keys of the applications in Redis: records, app access tokens, authorized users and public
 * subscriptions.
 */
@Bean()
export class AppStore {
    @Autowired()
    private redisClient!: RedisClient;

    // Conduit id per app in memory – checked for every incoming event, so it must not cost a Redis call.
    private readonly conduitIds: Map<string, string | null> = new Map<string, string | null>();

    /** The application with this client id, or null. */
    public async find(clientId: string): Promise<App | null> {
        return this.remember(clientId, await this.redisClient.get(RedisKeys.twitch.app(clientId), appSchema));
    }

    /** Conduit id of an application – from memory unless `fresh`. */
    public async getConduitId(clientId: string, fresh: boolean = false): Promise<string | null> {
        const cached: string | null | undefined = this.conduitIds.get(clientId);
        if (cached !== undefined && !fresh) return cached;
        return (await this.find(clientId))?.conduitId ?? null;
    }

    /** The application, created on its first IDENTIFY. */
    public async findOrCreate(clientId: string): Promise<App> {
        const existing: App | null = await this.find(clientId);
        if (existing) return existing;

        const now: number = Date.now();
        const app: App = {
            clientId,
            botUserId: null,
            subscriptionTypes: null,
            conduitId: null,
            hasAuthorizationSubscriptions: false,
            lastActiveAt: now,
            createdAt: now,
            updatedAt: now,
        };

        // Two IDENTIFY`s at once may both get here – only one creates the record, the other reads it.
        const created: boolean = await this.redisClient.createIfNotExists(
            RedisKeys.twitch.app(clientId),
            app,
            RedisKeys.twitch.appsIndex(),
            clientId,
        );
        if (created) {
            this.remember(clientId, app);
            return app;
        }

        const winner: App | null = await this.find(clientId);
        if (!winner) throw new MainError("APP_NOT_FOUND", `Application ${clientId} vanished right after it was created`);
        return winner;
    }

    /** Changes fields of an application (safe against concurrent changes). */
    public async update(clientId: string, patch: AppPatch): Promise<App | null> {
        const key: string = RedisKeys.twitch.app(clientId);
        const app: App | null = await this.redisClient.updateJson(key, appSchema, (current: App): App => ({
            ...current,
            ...patch,
            updatedAt: Date.now(),
        }));
        return this.remember(clientId, app);
    }

    /** Marks the application as used right now (IDENTIFY, or a session during the inactivity check). */
    public async markActive(clientId: string): Promise<void> {
        await this.update(clientId, {lastActiveAt: Date.now()});
    }

    /** Forgets the conduit of an app inactive since before `cutoff` – atomic, so an IDENTIFY in between wins. */
    public async deactivate(clientId: string, cutoff: number): Promise<string | null> {
        let removedConduitId: string | null = null;

        const key: string = RedisKeys.twitch.app(clientId);
        const app: App | null = await this.redisClient.updateJson(key, appSchema, (current: App): App => {
            // Reset per attempt – updateJson runs this again if the record changed meanwhile.
            removedConduitId = null;
            if (!current.conduitId || (current.lastActiveAt ?? current.updatedAt) > cutoff) return current;

            removedConduitId = current.conduitId;
            // lastActiveAt stays – the retention period keeps counting from the last use.
            return {
                ...current,
                conduitId: null,
                hasAuthorizationSubscriptions: false,
                lastActiveAt: current.lastActiveAt ?? current.updatedAt,
                updatedAt: Date.now(),
            };
        });

        this.remember(clientId, app);
        return removedConduitId;
    }

    /**
     * Deletes an app inactive since before `cutoff` with its token, users and public subscriptions; null if it was used
     * again.
     */
    public async removeInactive(clientId: string, cutoff: number): Promise<App | null> {
        const raw: unknown = await this.redisClient.evalScript(removeInactiveScript, [
            RedisKeys.twitch.app(clientId),
            RedisKeys.twitch.appToken(clientId),
            RedisKeys.twitch.appUsers(clientId),
            RedisKeys.twitch.appsIndex(),
            RedisKeys.twitch.appPublicSubscriptions(clientId),
        ], [String(cutoff), clientId]);

        const removed: App | null = this.redisClient.parse(raw, appSchema);
        // Unknown from now on – its webhooks are refused (after one look at Redis: another instance may have set it up
        // again).
        if (removed) this.conduitIds.set(clientId, null);
        return removed;
    }

    /** Client ids of all applications. */
    public async getClientIds(): Promise<string[]> {
        return await this.redisClient.getSetMembers(RedisKeys.twitch.appsIndex());
    }

    /** The cached app access token of an application. */
    public async getToken(clientId: string): Promise<AppToken | null> {
        return await this.redisClient.get(RedisKeys.twitch.appToken(clientId), appTokenSchema);
    }

    /** Caches an app access token until it expires. */
    public async saveToken(clientId: string, token: AppToken, expiresInSeconds: number): Promise<void> {
        await this.redisClient.set<AppToken>(RedisKeys.twitch.appToken(clientId), token, expiresInSeconds);
    }

    /** User ids that authorized the application. */
    public async getAuthorizedUsers(clientId: string): Promise<string[]> {
        return await this.redisClient.getSetMembers(RedisKeys.twitch.appUsers(clientId));
    }

    /** Adds authorized users. */
    public async addAuthorizedUsers(clientId: string, ...userIds: string[]): Promise<void> {
        await this.redisClient.addToSet(RedisKeys.twitch.appUsers(clientId), ...userIds);
    }

    /** The public subscriptions the app requested. */
    public async getPublicSubscriptions(clientId: string): Promise<PublicSubscription[]> {
        return await this.redisClient.getHashValues(
            RedisKeys.twitch.appPublicSubscriptions(clientId),
            publicSubscriptionSchema,
        );
    }

    /** Remembers a public subscription under its key (type, version, condition). */
    public async addPublicSubscription(clientId: string, key: string, subscription: PublicSubscription): Promise<void> {
        await this.redisClient.setHashField(RedisKeys.twitch.appPublicSubscriptions(clientId), key, subscription);
    }

    /** Forgets a public subscription; false if the app never requested it. */
    public async removePublicSubscription(clientId: string, key: string): Promise<boolean> {
        return await this.redisClient.deleteHashField(RedisKeys.twitch.appPublicSubscriptions(clientId), key);
    }

    /** Remembers when a user revoked the app – for `ttlSeconds`, shared by every instance. */
    public async markRevoked(clientId: string, userId: string, revokedAt: number, ttlSeconds: number): Promise<void> {
        await this.redisClient.set<number>(RedisKeys.twitch.appRevocation(clientId, userId), revokedAt, ttlSeconds);
    }

    /** When a user last revoked the app, or null if not within the remembered time. */
    public async getRevokedAt(clientId: string, userId: string): Promise<number | null> {
        return await this.redisClient.get(RedisKeys.twitch.appRevocation(clientId, userId), revokedAtSchema);
    }

    /** Removes a user that revoked the authorization. */
    public async removeAuthorizedUser(clientId: string, userId: string): Promise<void> {
        await this.redisClient.removeFromSet(RedisKeys.twitch.appUsers(clientId), userId);
    }

    /** Keeps the conduit id in memory. */
    private remember(clientId: string, app: App | null): App | null {
        if (app) this.conduitIds.set(clientId, app.conduitId);
        return app;
    }
}
