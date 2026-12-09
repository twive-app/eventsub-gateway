import {Autowired, Bean} from "@core/bean/BeanDecorators.ts";
import type {RedisClient} from "@core/redis/RedisClient.ts";
import {RedisKeys} from "@core/redis/RedisKeys.ts";
import {TwitchRateLimitHelper, type TwitchRateLimitHeaders} from "@twitch/TwitchRateLimitHelper.ts";

// The bucket refills completely within a minute – an app without calls for 10 minutes has a full one, the key can go.
const bucketTtlMs: number = 10 * 60 * 1000;

// The steps of TwitchRateLimitHelper in Lua, on the clock of Redis so every instance counts the same time. Every script
// reads the bucket (HASH tokens, updatedAt, limit) and refills it – a missing one is full.
const refillScript: string = `
local function now()
    local time = redis.call("TIME")
    return tonumber(time[1]) * 1000 + math.floor(tonumber(time[2]) / 1000)
end

local function refill(key, at, share, defaultLimit, window)
    local state = redis.call("HMGET", key, "tokens", "updatedAt", "limit")
    local limit = tonumber(state[3]) or defaultLimit
    local capacity = limit * share
    local tokens = tonumber(state[1])
    local updatedAt = tonumber(state[2])
    if tokens == nil or updatedAt == nil then return capacity, limit end
    return math.min(capacity, tokens + math.max(0, at - updatedAt) * capacity / window), limit
end

local function save(key, tokens, at, limit, ttl)
    redis.call("HSET", key, "tokens", tostring(tokens), "updatedAt", tostring(at), "limit", tostring(limit))
    redis.call("PEXPIRE", key, ttl)
end
`;

// ARGV: cost, floor, share, default limit, refill window, TTL – the wait in ms (0 = taken) and the points left.
const takeScript: string = `${refillScript}
local cost, floor, share = tonumber(ARGV[1]), tonumber(ARGV[2]), tonumber(ARGV[3])
local window, ttl = tonumber(ARGV[5]), tonumber(ARGV[6])
local at = now()
local tokens, limit = refill(KEYS[1], at, share, tonumber(ARGV[4]), window)
local capacity = limit * share
local points = math.min(cost, capacity)
local keep = math.max(0, math.min(floor, capacity - points))

if tokens - points >= keep then
    tokens = tokens - points
    save(KEYS[1], tokens, at, limit, ttl)
    return {0, tostring(tokens)}
end
save(KEYS[1], tokens, at, limit, ttl)
return {math.ceil((keep + points - tokens) * window / capacity), tostring(tokens)}
`;

// ARGV: remaining ("" = unknown), limit ("" = unknown), share, default limit, refill window, TTL – the points left.
const syncScript: string = `${refillScript}
local remaining, reported, share = tonumber(ARGV[1]), tonumber(ARGV[2]), tonumber(ARGV[3])
local window, ttl = tonumber(ARGV[5]), tonumber(ARGV[6])
local at = now()
local tokens, limit = refill(KEYS[1], at, share, tonumber(ARGV[4]), window)
if reported ~= nil and reported > 0 and reported ~= limit then
    tokens = math.min(tokens, reported * share)
    limit = reported
end
if remaining ~= nil then
    tokens = math.max(0, math.min(tokens, remaining - (limit - limit * share)))
end
save(KEYS[1], tokens, at, limit, ttl)
return tostring(tokens)
`;

// KEYS: the buckets; ARGV: reserve, share, default limit, refill window – how many have fewer points than the reserve.
const countBelowScript: string = `${refillScript}
local reserve, share = tonumber(ARGV[1]), tonumber(ARGV[2])
local at = now()
local count = 0
for _, key in ipairs(KEYS) do
    local tokens, limit = refill(key, at, share, tonumber(ARGV[3]), tonumber(ARGV[4]))
    if tokens < math.max(0, math.min(reserve, limit * share - 1)) then count = count + 1 end
end
return count
`;

/**
 * Owns app:<clientId>:rate-limit – Twitch's request bucket of every app, shared by every instance: one bucket per
 * client id, counted on the clock of Redis.
 */
@Bean()
export class TwitchRateLimitStore {
    @Autowired()
    private redisClient!: RedisClient;

    /** Takes `cost` points if `floor` points stay in the bucket – 0, or the ms until there are enough. */
    public async take(clientId: string, cost: number, floor: number, share: number): Promise<number> {
        const reply: unknown = await this.redisClient.evalScript(
            takeScript,
            [RedisKeys.apps.rateLimit(clientId)],
            [String(cost), String(floor), ...TwitchRateLimitStore.bucketArgs(share)],
        );
        const [waitMs]: unknown[] = Array.isArray(reply) ? reply : [];
        return Math.max(0, Number(waitMs ?? 0));
    }

    /** Aligns the bucket with what Twitch reported in a response (size and points left); the points it keeps. */
    public async sync(clientId: string, headers: TwitchRateLimitHeaders, share: number): Promise<number> {
        const reply: unknown = await this.redisClient.evalScript(
            syncScript,
            [RedisKeys.apps.rateLimit(clientId)],
            [String(headers.remaining ?? ""), String(headers.limit ?? ""), ...TwitchRateLimitStore.bucketArgs(share)],
        );
        return Number(reply);
    }

    /** How many of these apps have fewer points left than the reserve – in one round trip. */
    public async countBelow(clientIds: string[], reserve: number, share: number): Promise<number> {
        if (clientIds.length === 0) return 0;
        const reply: unknown = await this.redisClient.evalScript(
            countBelowScript,
            clientIds.map((clientId: string): string => RedisKeys.apps.rateLimit(clientId)),
            [
                String(reserve),
                String(share),
                String(TwitchRateLimitHelper.defaultLimit),
                String(TwitchRateLimitHelper.refillWindowMs),
            ],
        );
        return Number(reply ?? 0);
    }

    /** The arguments every script that writes a bucket shares: share, default limit, refill window, TTL. */
    private static bucketArgs(share: number): string[] {
        return [
            String(share),
            String(TwitchRateLimitHelper.defaultLimit),
            String(TwitchRateLimitHelper.refillWindowMs),
            String(bucketTtlMs),
        ];
    }
}
