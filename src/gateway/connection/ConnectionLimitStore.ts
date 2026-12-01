import {Autowired, Bean} from "@core/bean/BeanDecorators.ts";
import type {RedisClient} from "@core/redis/RedisClient.ts";
import {RedisKeys} from "@core/redis/RedisKeys.ts";

// Takes a slot of an address if it has fewer than ARGV[1] connections on every instance together (0 = no limit) and
// books it on the instance's share. 1 = taken.
const acquireScript: string = `
local count = tonumber(redis.call("GET", KEYS[1]) or "0")
local limit = tonumber(ARGV[1])
if limit > 0 and count >= limit then return 0 end
redis.call("INCR", KEYS[1])
redis.call("HINCRBY", KEYS[2], ARGV[2], 1)
return 1
`;

// Gives a slot back – only if the instance's share still has it (a gone-instance cleanup may have undone it already).
const releaseScript: string = `
local own = tonumber(redis.call("HGET", KEYS[2], ARGV[1]) or "0")
if own <= 0 then return 0 end
if own == 1 then redis.call("HDEL", KEYS[2], ARGV[1]) else redis.call("HINCRBY", KEYS[2], ARGV[1], -1) end
if redis.call("DECR", KEYS[1]) <= 0 then redis.call("DEL", KEYS[1]) end
return 1
`;

// Undoes the share of a gone instance: KEYS[1] is its hash, KEYS[2..] the address counters, ARGV the limit keys.
const releaseInstanceScript: string = `
for i = 2, #KEYS do
    local own = tonumber(redis.call("HGET", KEYS[1], ARGV[i - 1]) or "0")
    if own > 0 and redis.call("DECRBY", KEYS[i], own) <= 0 then redis.call("DEL", KEYS[i]) end
end
redis.call("DEL", KEYS[1])
return #KEYS - 1
`;

/**
 * Owns the connection limit keys in Redis: open connections per address on every instance together, and each
 * instance's share of them – so the share of a crashed instance can be undone.
 */
@Bean()
export class ConnectionLimitStore {
    @Autowired()
    private redisClient!: RedisClient;

    /** Takes a connection slot of an address for an instance; false if the address has `limit` already. */
    public async acquire(instanceId: string, addressKey: string, limit: number): Promise<boolean> {
        return Number(await this.redisClient.evalScript(acquireScript, [
            RedisKeys.gateway.addressConnections(addressKey),
            RedisKeys.gateway.instanceAddressConnections(instanceId),
        ], [String(limit), addressKey])) === 1;
    }

    /** Gives a slot of an address back. */
    public async release(instanceId: string, addressKey: string): Promise<void> {
        await this.redisClient.evalScript(releaseScript, [
            RedisKeys.gateway.addressConnections(addressKey),
            RedisKeys.gateway.instanceAddressConnections(instanceId),
        ], [addressKey]);
    }

    /** Undoes every slot of a gone instance; the number of addresses it had. */
    public async releaseInstance(instanceId: string): Promise<number> {
        const shareKey: string = RedisKeys.gateway.instanceAddressConnections(instanceId);
        const addressKeys: string[] = await this.redisClient.getHashFields(shareKey);
        return Number(await this.redisClient.evalScript(releaseInstanceScript, [
            shareKey,
            ...addressKeys.map((addressKey: string): string => RedisKeys.gateway.addressConnections(addressKey)),
        ], addressKeys));
    }
}
