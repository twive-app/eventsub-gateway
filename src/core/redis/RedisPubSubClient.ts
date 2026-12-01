import {RedisClient as BunRedisClient} from "bun";
import {Autowired, Bean, ShutdownHook} from "@core/bean/BeanDecorators.ts";
import type {ConfigManager} from "@core/config/ConfigManager.ts";
import type {Logger} from "@core/logging/Logger.ts";
import {RedisClient} from "@core/redis/RedisClient.ts";

const connectTimeoutMs: number = 3000;
const maxReconnectDelayMs: number = 5000;

/** Called with every message of a subscribed channel. */
export type RedisMessageListener = (message: string) => void;

/**
 * The second connection to Redis, for Pub/Sub: a subscribed connection may run no other command, so it never shares
 * RedisClient's. Reconnects on its own and subscribes every channel again – messages published meanwhile are lost.
 */
@Bean()
export class RedisPubSubClient {
    @Autowired()
    private configManager!: ConfigManager;

    @Autowired()
    private logger!: Logger;

    private client: BunRedisClient | null = null;
    private opening: Promise<BunRedisClient> | null = null;
    private reconnectTimer: Timer | null = null;
    private reconnectAttempts: number = 0;
    private shuttingDown: boolean = false;
    // Channel → listener, subscribed again after every reconnect.
    private readonly listeners: Map<string, RedisMessageListener> = new Map<string, RedisMessageListener>();

    /**
     * Subscribes to a channel (opens the connection on first use); kept across reconnects. If Redis can't be reached,
     * it throws and keeps trying in the background.
     */
    public async subscribe(channel: string, listener: RedisMessageListener): Promise<void> {
        this.listeners.set(channel, listener);
        try {
            const client: BunRedisClient = await this.open();
            await client.subscribe(channel, (message: string): void => this.receive(channel, message));
        } catch (error) {
            this.scheduleReconnect();
            throw error;
        }
    }

    /** Whether the connection is up and every channel subscribed. */
    public isConnected(): boolean {
        return this.client?.connected ?? false;
    }

    /** Closes the connection on shutdown – before RedisClient's. */
    @ShutdownHook(95)
    public close(): void {
        this.shuttingDown = true;
        if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
        this.client?.close();
        this.client = null;
    }

    /** Hands a message to the listener of its channel – a failing listener doesn't end the subscription. */
    private receive(channel: string, message: string): void {
        try {
            this.listeners.get(channel)?.(message);
        } catch (error) {
            this.logger.warnThrottled("REDIS", "A Pub/Sub listener failed", {
                channel,
            }, error);
        }
    }

    /** The connected client – opened once, shared by every caller while it connects. */
    private async open(): Promise<BunRedisClient> {
        if (this.client?.connected) return this.client;
        this.opening ??= this.connect().finally((): void => {
            this.opening = null;
        });
        return await this.opening;
    }

    /** Opens a new connection; a lost one schedules a reconnect. */
    private async connect(): Promise<BunRedisClient> {
        const client: BunRedisClient = new BunRedisClient(RedisClient.connectionUrl(this.configManager.get().redis), {
            autoReconnect: false,
            enableOfflineQueue: false,
            connectionTimeout: connectTimeoutMs,
        });
        client.onclose = (error: Error): void => {
            if (this.shuttingDown || this.client !== client) return;
            this.logger.warn("REDIS", "Pub/Sub connection lost", {
                reason: error.message,
            });
            this.client = null;
            this.scheduleReconnect();
        };

        await client.connect();
        this.client = client;
        this.reconnectAttempts = 0;
        return client;
    }

    /** Reconnects with a growing delay (1 s, 2 s … at most 5 s) and subscribes every channel again. */
    private scheduleReconnect(): void {
        if (this.reconnectTimer || this.shuttingDown) return;

        this.reconnectAttempts++;
        const delay: number = Math.min(this.reconnectAttempts * 1000, maxReconnectDelayMs);
        this.reconnectTimer = setTimeout((): void => {
            this.reconnectTimer = null;
            void this.resubscribe();
        }, delay);
    }

    /** After a lost connection: a new one with every channel – or the next attempt. */
    private async resubscribe(): Promise<void> {
        try {
            const client: BunRedisClient = await this.open();
            for (const channel of this.listeners.keys()) {
                await client.subscribe(channel, (message: string): void => this.receive(channel, message));
            }
            this.logger.success("REDIS", "Pub/Sub connection back, channels subscribed again", {
                count: this.listeners.size,
            });
        } catch (error) {
            this.logger.warnThrottled("REDIS", "Pub/Sub reconnect failed", undefined, error);
            this.scheduleReconnect();
        }
    }
}
