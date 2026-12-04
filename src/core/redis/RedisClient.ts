import {RedisClient as BunRedisClient} from "bun";
import type {ZodSafeParseResult, ZodType} from "zod";
import {Autowired, Bean, HealthCheck, PostConstruct, ShutdownHook} from "@core/bean/BeanDecorators.ts";
import {BeanManager, type HealthCheckResult} from "@core/bean/BeanManager.ts";
import type {ConfigManager, ConfigValues} from "@core/config/ConfigManager.ts";
import {MainError} from "@core/error/ErrorReporter.ts";
import type {Logger} from "@core/logging/Logger.ts";
import {RedisClientTransaction, type RedisCommand} from "@core/redis/RedisClientTransaction.ts";
import {RedisKeys} from "@core/redis/RedisKeys.ts";

const connectTimeoutMs: number = 3000;
const healthPingTimeoutMs: number = 1000;
const maxReconnectDelayMs: number = 5000;
const maxUpdateAttempts: number = 10;
// Upper bound of the random pause before another attempt – doubles per attempt (5, 10, 20 … ms), at most 100 ms.
const updateBackoffBaseMs: number = 5;
const updateBackoffMaxMs: number = 100;
// Writes the new value only if the key still holds the value that was read (optimistic locking).
const compareAndSetScript: string = `
if redis.call("GET", KEYS[1]) == ARGV[1] then
    redis.call("SET", KEYS[1], ARGV[2], "KEEPTTL")
    return 1
end
return 0
`;

// Runs a list of commands atomically in one script – replaces MULTI/EXEC on the shared connection.
const transactionScript: string = `
local results = {}
local position = 2
local keyIndex = 1
for i = 1, tonumber(ARGV[1]) do
    local command = {ARGV[position]}
    local keyCount = tonumber(ARGV[position + 1])
    local argCount = tonumber(ARGV[position + 2])
    for j = 1, keyCount do
        command[#command + 1] = KEYS[keyIndex]
        keyIndex = keyIndex + 1
    end
    for j = 1, argCount do command[#command + 1] = ARGV[position + 2 + j] end
    position = position + 3 + argCount
    results[i] = redis.call(unpack(command))
end
return results
`;

/** The one connection to Redis (Bun client): JSON values with zod, atomic scripts and reconnects. */
@Bean()
export class RedisClient {
    private client: BunRedisClient | null = null;
    private reconnectTimer: Timer | null = null;
    private reconnectAttempts: number = 0;
    private shuttingDown: boolean = false;
    private readonly connectionWaiters: Set<() => void> = new Set<() => void>();
    // Script source → its SHA1 for EVALSHA.
    private readonly scriptHashes: Map<string, string> = new Map<string, string>();

    @Autowired()
    private configManager!: ConfigManager;

    @Autowired()
    private logger!: Logger;

    /** Connects on startup – without Redis the gateway still starts and keeps reconnecting. */
    @PostConstruct()
    public initialize(): void {
        RedisKeys.setPrefix(this.configManager.get().redis.keyPrefix);

        const client: BunRedisClient = new BunRedisClient(RedisClient.connectionUrl(this.configManager.get().redis), {
            autoReconnect: false,
            enableOfflineQueue: false,
            connectionTimeout: connectTimeoutMs,
        });

        client.onconnect = (): void => {
            this.reconnectAttempts = 0;
            const {host, port, db, tls, keyPrefix}: ConfigValues["redis"] = this.configManager.get().redis;
            this.logger.success("REDIS", "Connected", {
                host,
                port,
                db,
                tls,
                prefix: keyPrefix,
            });
            // Wake up commands that are waiting for the connection.
            for (const resolve of this.connectionWaiters) resolve();
            this.connectionWaiters.clear();
        };

        client.onclose = (error: Error): void => {
            if (this.shuttingDown) return;
            this.logger.error("REDIS", "Connection lost", {
                reason: error.message,
            });
            this.scheduleReconnect();
        };

        this.client = client;
        this.connect();
    }

    /** Runs every @OnRedisReady method once the first connection is up – not again after a reconnect. */
    @PostConstruct()
    public announceReady(): void {
        this.whenConnected().then((): Promise<void> => BeanManager.emit("redis:ready")).catch((): void => undefined);
    }

    /** Round trip of a PING in ms, or null if Redis doesn't answer within the timeout. */
    public async ping(timeoutMs: number): Promise<number | null> {
        const client: BunRedisClient | null = this.client;
        if (!client?.connected) return null;

        const startedAt: number = performance.now();
        try {
            const reply: unknown = await Promise.race([client.send("PING", []), Bun.sleep(timeoutMs).then((): null => null)]);
            return reply === "PONG" ? Math.round((performance.now() - startedAt) * 10) / 10 : null;
        } catch {
            return null;
        }
    }

    /** Resolves once Redis is connected – right away if it already is. */
    public whenConnected(): Promise<void> {
        if (this.client?.connected) return Promise.resolve();
        return new Promise<void>((resolve: () => void): void => {
            this.connectionWaiters.add(resolve);
        });
    }

    /** GET /health: a PING with its latency – without Redis the gateway can't work. */
    @HealthCheck("redis")
    public async checkHealth(): Promise<HealthCheckResult> {
        const latencyMs: number | null = await this.ping(healthPingTimeoutMs);
        return {
            ok: latencyMs !== null,
            failure: "redis unreachable",
            details: {latencyMs},
        };
    }

    /** Reads a JSON value, validated by the schema if given; null if missing or invalid. */
    public get<T>(key: string, schema?: ZodType<T>): Promise<T | null> {
        return this.execute(async (client: BunRedisClient): Promise<T | null> => {
            const value: string | null = await client.get(key);
            if (value === null) return null;
            if (schema) return this.parse(value, schema);
            return JSON.parse(value) as T;
        });
    }

    /** Reads several JSON values in one round trip; invalid or missing ones are null. */
    public mGet<T>(keys: string[], schema: ZodType<T>): Promise<(T | null)[]> {
        return this.execute(async (client: BunRedisClient): Promise<(T | null)[]> => {
            if (keys.length === 0) return [];

            const values: unknown = await client.send("MGET", keys);
            return (values as unknown[]).map((value: unknown): T | null => this.parse(value, schema));
        });
    }

    /** Writes a JSON value, optionally with an expiration in seconds. */
    public set<T>(key: string, value: T, expireSeconds?: number): Promise<void> {
        return this.execute(async (client: BunRedisClient): Promise<void> => {
            const args: string[] = [key, JSON.stringify(value)];
            if (expireSeconds) args.push("EX", String(Math.ceil(expireSeconds)));
            await client.send("SET", args);
        });
    }

    /** Writes a JSON value with an expiration in seconds and returns the one it replaced, atomically (SET … GET). */
    public getAndSet<T>(key: string, value: T, expireSeconds: number, schema: ZodType<T>): Promise<T | null> {
        return this.execute(async (client: BunRedisClient): Promise<T | null> => {
            const previous: unknown = await client.send("SET", [
                key,
                JSON.stringify(value),
                "EX",
                String(Math.ceil(expireSeconds)),
                "GET",
            ]);
            return this.parse(previous, schema);
        });
    }

    /** Deletes keys. */
    public delete(...keys: string[]): Promise<void> {
        return this.execute(async (client: BunRedisClient): Promise<void> => {
            if (keys.length === 0) return;
            await client.send("DEL", keys);
        });
    }

    /** Writes a JSON value only if the key doesn't exist yet; true if it was written. */
    public setIfNotExists<T>(key: string, value: T, expireSeconds: number): Promise<boolean> {
        return this.execute(async (client: BunRedisClient): Promise<boolean> => {
            const result: unknown = await client.send("SET", [
                key,
                JSON.stringify(value),
                "NX",
                "EX",
                String(Math.ceil(expireSeconds)),
            ]);
            return result === "OK";
        });
    }

    /** Creates a record only if it doesn't exist and adds it to an index set, atomically. */
    public async createIfNotExists<T>(key: string, value: T, indexKey: string, member: string): Promise<boolean> {
        const [result]: unknown[] = await this.transaction((multi: RedisClientTransaction): void => {
            multi.set(key, JSON.stringify(value), {
                condition: "NX",
            }).sAdd(indexKey, member);
        });
        return result === "OK";
    }

    /**
     * Read-modify-write of a JSON value, retried if it changed meanwhile; null if the key is missing. Between attempts,
     * it waits a random moment – callers that collided would otherwise read and write in lockstep again and collide
     * again.
     */
    public async updateJson<T>(key: string, schema: ZodType<T>, mutate: (current: T) => T): Promise<T | null> {
        // The written value, null if the key is missing, undefined if it changed meanwhile.
        type Attempt = T | null | undefined;

        for (let attempt: number = 1; attempt <= maxUpdateAttempts; attempt++) {
            if (attempt > 1) await Bun.sleep(
                Math.random() * Math.min(updateBackoffBaseMs * 2 ** (attempt - 2), updateBackoffMaxMs),
            );

            const written: Attempt = await this.execute(async (client: BunRedisClient): Promise<Attempt> => {
                const raw: string | null = await client.get(key);
                if (raw === null) return null;

                // Not JSON or not the schema – like get(): no value to update.
                const current: T | null = this.parse(raw, schema);
                if (current === null) return null;

                const next: T = mutate(current);
                const swapped: unknown = await this.runScript(
                    client,
                    compareAndSetScript,
                    [key],
                    [raw, JSON.stringify(next)],
                );
                // undefined = someone else changed the value in between, read it again.
                return swapped === 1 ? next : undefined;
            });

            if (written !== undefined) return written;
        }

        throw new MainError("REDIS_UPDATE_CONFLICT", `Could not update ${key} after ${maxUpdateAttempts} attempts`);
    }

    /** Runs the collected commands atomically (one Lua script, never MULTI/EXEC on the shared connection). */
    public transaction(build: (multi: RedisClientTransaction) => void): Promise<unknown[]> {
        return this.execute(async (client: BunRedisClient): Promise<unknown[]> => {
            const multi: RedisClientTransaction = new RedisClientTransaction();
            build(multi);
            if (multi.commands.length === 0) return [];

            const keys: string[] = multi.commands.flatMap((command: RedisCommand): string[] => command.keys);
            const args: string[] = [String(multi.commands.length)];
            for (const command of multi.commands) args.push(
                command.name,
                String(command.keys.length),
                String(command.args.length),
                ...command.args,
            );
            return await this.runScript(client, transactionScript, keys, args) as unknown[];
        });
    }

    /** Sends the collected commands without waiting in between – not atomic. */
    public pipeline(build: (multi: RedisClientTransaction) => void): Promise<unknown[]> {
        return this.execute(async (client: BunRedisClient): Promise<unknown[]> => {
            const multi: RedisClientTransaction = new RedisClientTransaction();
            build(multi);
            return await Promise.all(multi.commands.map(({name, keys, args}: RedisCommand): Promise<unknown> =>
                client.send(name, [...keys, ...args])),
            );
        });
    }

    /** Runs a Lua script; every key must be passed in `keys`, never built inside the script. */
    public evalScript(script: string, keys: string[], args: string[]): Promise<unknown> {
        return this.execute(async (client: BunRedisClient): Promise<unknown> =>
            await this.runScript(client, script, keys, args),
        );
    }

    /** Publishes a message on a Pub/Sub channel; the number of subscribers that received it. */
    public publish(channel: string, message: string): Promise<number> {
        return this.execute(async (client: BunRedisClient): Promise<number> => {
            return await client.publish(channel, message);
        });
    }

    /** Adds members to a set. */
    public addToSet(key: string, ...members: string[]): Promise<void> {
        return this.execute(async (client: BunRedisClient): Promise<void> => {
            if (members.length === 0) return;
            await client.send("SADD", [key, ...members]);
        });
    }

    /** Removes members from a set. */
    public removeFromSet(key: string, ...members: string[]): Promise<void> {
        return this.execute(async (client: BunRedisClient): Promise<void> => {
            if (members.length === 0) return;
            await client.send("SREM", [key, ...members]);
        });
    }

    /** All members of a set. */
    public getSetMembers(key: string): Promise<string[]> {
        return this.execute(async (client: BunRedisClient): Promise<string[]> => {
            return await client.smembers(key);
        });
    }

    /** Sets one field of a hash to a JSON value. */
    public setHashField<T>(key: string, field: string, value: T): Promise<void> {
        return this.execute(async (client: BunRedisClient): Promise<void> => {
            await client.send("HSET", [key, field, JSON.stringify(value)]);
        });
    }

    /** Deletes one field of a hash; false if it didn't exist. */
    public deleteHashField(key: string, field: string): Promise<boolean> {
        return this.execute(async (client: BunRedisClient): Promise<boolean> => {
            return Number(await client.send("HDEL", [key, field])) > 0;
        });
    }

    /** Every field name of a hash. */
    public getHashFields(key: string): Promise<string[]> {
        return this.execute(async (client: BunRedisClient): Promise<string[]> => {
            const fields: unknown = await client.send("HKEYS", [key]);
            return Array.isArray(fields) ? fields.map((field: unknown): string => String(field)) : [];
        });
    }

    /** Every value of a hash, parsed and validated – invalid ones are skipped. */
    public getHashValues<T>(key: string, schema: ZodType<T>): Promise<T[]> {
        return this.execute(async (client: BunRedisClient): Promise<T[]> => {
            const values: unknown = await client.send("HVALS", [key]);
            return (Array.isArray(values) ? values as unknown[] : [])
                .map((value: unknown): T | null => this.parse(value, schema))
                .filter((value: T | null): value is T => value !== null);
        });
    }

    /** Parses a JSON string and validates it; null if it is no string, no JSON or invalid. */
    public parse<T>(value: unknown, schema: ZodType<T>): T | null {
        if (typeof value !== "string") return null;

        let json: unknown;
        try {
            json = JSON.parse(value);
        } catch {
            return null;
        }

        const parsed: ZodSafeParseResult<T> = schema.safeParse(json);
        return parsed.success ? parsed.data : null;
    }

    /** Closes the connection last on shutdown – after everything that still writes to Redis. */
    @ShutdownHook(100)
    public close(): void {
        this.shuttingDown = true;
        if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
        if (!this.client?.connected) return;

        this.logger.info("REDIS", "Closing the connection");
        this.client.close();
    }

    /** Runs a command, waiting up to 3 s for a lost connection – then it fails fast instead of queueing. */
    private async execute<T>(command: (client: BunRedisClient) => Promise<T>): Promise<T> {
        if (!this.client) throw new MainError("REDIS_NOT_INITIALIZED", "Redis has not been initialized yet");

        if (!this.client.connected) {
            await new Promise<void>((resolve: () => void): void => {
                const timer: Timer = setTimeout((): void => {
                    this.connectionWaiters.delete(done);
                    resolve();
                }, connectTimeoutMs);
                const done: () => void = (): void => {
                    clearTimeout(timer);
                    resolve();
                };
                this.connectionWaiters.add(done);
            });

            if (!this.client.connected) throw new MainError("REDIS_NOT_READY", "Redis is not connected");
        }

        return await command(this.client);
    }

    /**
     * Runs a script by its SHA1 (EVALSHA) instead of sending its source every time – the dispatch script runs for every
     * event. Redis doesn't know it yet (first call, Redis restarted): EVAL once, which caches it.
     */
    private async runScript(client: BunRedisClient, script: string, keys: string[], args: string[]): Promise<unknown> {
        let sha: string | undefined = this.scriptHashes.get(script);
        if (!sha) {
            sha = new Bun.CryptoHasher("sha1").update(script).digest("hex");
            this.scriptHashes.set(script, sha);
        }

        try {
            return await client.send("EVALSHA", [sha, String(keys.length), ...keys, ...args]);
        } catch (error) {
            if (!(error instanceof Error) || !error.message.includes("NOSCRIPT")) throw error;
            return await client.send("EVAL", [script, String(keys.length), ...keys, ...args]);
        }
    }

    /** Opens the connection; a failure schedules a reconnect. */
    private connect(): void {
        this.client?.connect().catch((error: unknown): void => {
            if (this.shuttingDown || this.client?.connected) return;
            this.logger.error("REDIS", "Connection failed", {
                reason: error instanceof Error ? error.message : String(error),
            });
            this.scheduleReconnect();
        });
    }

    /** Reconnects with a growing delay (1 s, 2 s … at most 5 s). */
    private scheduleReconnect(): void {
        if (this.reconnectTimer) return;

        this.reconnectAttempts++;
        const delay: number = Math.min(this.reconnectAttempts * 1000, maxReconnectDelayMs);
        this.logger.warn("REDIS", "Reconnecting", {
            in: `${delay / 1000}s`,
            attempt: this.reconnectAttempts,
        });

        this.reconnectTimer = setTimeout((): void => {
            this.reconnectTimer = null;
            this.connect();
        }, delay);
    }

    /** redis:// URL from the configuration, with URL-encoded credentials. */
    /** The URL of the configured Redis – `rediss://` with REDIS_TLS (certificate checked against system CAs). */
    public static connectionUrl({host, port, username, password, db, tls}: ConfigValues["redis"]): string {
        const auth: string = username || password ? `${encodeURIComponent(username)}:${encodeURIComponent(password)}@` : "";
        return `${tls ? "rediss" : "redis"}://${auth}${host}:${port}/${db}`;
    }
}
