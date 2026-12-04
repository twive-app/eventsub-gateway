import {Autowired, Bean} from "@core/bean/BeanDecorators.ts";
import type {RedisClient} from "@core/redis/RedisClient.ts";
import type {RedisClientTransaction} from "@core/redis/RedisClientTransaction.ts";
import {RedisKeys} from "@core/redis/RedisKeys.ts";

// Counts a failure; the first one of a window sets its length. Returns the count and the time left in the window.
const recordScript: string = `
local count = redis.call("INCR", KEYS[1])
if count == 1 then redis.call("PEXPIRE", KEYS[1], ARGV[1]) end
return {count, redis.call("PTTL", KEYS[1])}
`;

/** Failed authentications of an address within its window, on every instance together. */
export interface AuthFailureCount {
    count: number;
    remainingMs: number;
}

/** Owns the auth failure keys in Redis: failed authentications per address, expiring with their window. */
@Bean()
export class AppAuthFailureStore {
    @Autowired()
    private redisClient!: RedisClient;

    /** Counts a failed authentication of an address; a new window lasts `windowMs`. */
    public async record(addressKey: string, windowMs: number): Promise<AuthFailureCount> {
        const reply: unknown = await this.redisClient.evalScript(
            recordScript,
            [RedisKeys.addresses.authFailures(addressKey)],
            [String(windowMs)],
        );
        const [count, remainingMs]: unknown[] = Array.isArray(reply) ? reply : [];
        return {
            count: Number(count ?? 0),
            remainingMs: Math.max(0, Number(remainingMs ?? 0)),
        };
    }

    /** The failures of an address in its current window – null if it has none. */
    public async get(addressKey: string): Promise<AuthFailureCount | null> {
        const key: string = RedisKeys.addresses.authFailures(addressKey);
        const [count, remainingMs]: unknown[] = await this.redisClient.pipeline(
            (multi: RedisClientTransaction): void => {
                multi.get(key);
                multi.pTtl(key);
            },
        );
        if (count === null || count === undefined || Number(remainingMs) <= 0) return null;
        return {
            count: Number(count),
            remainingMs: Number(remainingMs),
        };
    }
}
