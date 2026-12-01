import {Autowired, Bean} from "@core/bean/BeanDecorators.ts";
import type {RedisClient} from "@core/redis/RedisClient.ts";
import type {RedisClientTransaction} from "@core/redis/RedisClientTransaction.ts";
import {RedisKeys} from "@core/redis/RedisKeys.ts";

// Sets a new TTL – only while the lock still holds this token.
const extendScript: string = `
if redis.call("GET", KEYS[1]) ~= ARGV[1] then return 0 end
redis.call("PEXPIRE", KEYS[1], ARGV[2])
return 1
`;

// Frees the lock – only while it still holds this token. ARGV[2] > 0 keeps it that many ms longer instead.
const releaseScript: string = `
if redis.call("GET", KEYS[1]) ~= ARGV[1] then return 0 end
if tonumber(ARGV[2]) > 0 then
    redis.call("PEXPIRE", KEYS[1], ARGV[2])
else
    redis.call("DEL", KEYS[1])
end
return 1
`;

/** Owns the lock keys in Redis: SET NX PX with a token, extended and freed only by the holder of that token. */
@Bean()
export class LockStore {
    @Autowired()
    private redisClient!: RedisClient;

    /** Takes the lock if nobody holds it; true if it is now held with this token for `ttlMs`. */
    public async acquire(name: string[], token: string, ttlMs: number): Promise<boolean> {
        const [result]: unknown[] = await this.redisClient.transaction((multi: RedisClientTransaction): void => {
            multi.set(RedisKeys.cluster.lock(name), token, {
                expiration: {
                    type: "PX",
                    value: ttlMs,
                },
                condition: "NX",
            });
        });
        return result === "OK";
    }

    /** Gives a held lock a new TTL; false if it expired or another token holds it now. */
    public async extend(name: string[], token: string, ttlMs: number): Promise<boolean> {
        return Number(await this.redisClient.evalScript(extendScript, [RedisKeys.cluster.lock(name)], [
            token,
            String(Math.ceil(ttlMs)),
        ])) === 1;
    }

    /**
     * Frees a held lock – or, with `keepMs` > 0, lets it expire only after that time; false if this token no longer
     * held it.
     */
    public async release(name: string[], token: string, keepMs: number = 0): Promise<boolean> {
        return Number(await this.redisClient.evalScript(releaseScript, [RedisKeys.cluster.lock(name)], [
            token,
            String(Math.max(0, Math.ceil(keepMs))),
        ])) === 1;
    }
}
