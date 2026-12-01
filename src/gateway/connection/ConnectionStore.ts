import z from "zod";
import {Autowired, Bean} from "@core/bean/BeanDecorators.ts";
import type {ConfigManager} from "@core/config/ConfigManager.ts";
import type {InstanceManager} from "@core/instance/InstanceManager.ts";
import type {RedisClient} from "@core/redis/RedisClient.ts";
import type {RedisClientTransaction} from "@core/redis/RedisClientTransaction.ts";
import {RedisKeys} from "@core/redis/RedisKeys.ts";
import {SessionStore} from "@gateway/session/SessionStore.ts";

const pendingConnectionSchema = z.object({
    connectionId: z.string(),
    remoteAddress: z.string(),
    connectedAt: z.number(),
    authenticating: z.boolean(),
    // Null for entries written before instances had ids.
    instanceId: z.string().nullable().default(null),
});

/**
 * A connection that hasn't identified yet – `authenticating` while IDENTIFY/RESUME runs, `instanceId` is the instance
 * whose socket it is.
 */
export interface PendingConnection {
    connectionId: string;
    remoteAddress: string;
    connectedAt: number;
    authenticating: boolean;
    instanceId: string | null;
}

const gatewayConnectionSchema = z.object({
    connectionId: z.string(),
    sessionId: z.string(),
    remoteAddress: z.string(),
    connectedAt: z.number(),
    lastHeartbeatAt: z.number(),
    instanceId: z.string().nullable().default(null),
});

/** An identified connection with its session, last heartbeat and the instance whose socket it is. */
interface GatewayConnectionData {
    connectionId: string;
    sessionId: string;
    remoteAddress: string;
    connectedAt: number;
    lastHeartbeatAt: number;
    instanceId: string | null;
}

/** Identifies a connection and (once identified) its app and session. */
export interface ConnectionRef {
    connectionId: string;
    clientId: string | null;
    sessionId: string | null;
}

/** Result of claiming the pending entry for IDENTIFY/RESUME. */
export type ClaimResult = {status: "claimed"; pending: PendingConnection} | {status: "expired"} | {status: "busy"};

/** What Redis knows about a connection, for the timeout check. */
export type ConnectionState =
    | {status: "pending"; exists: boolean}
    | {status: "authenticated"; connection: GatewayConnectionData | null};

// Records the heartbeat and extends connection and session TTLs in one step; returns the session's sequence number.
const heartbeatScript: string = `
local raw = redis.call("GET", KEYS[1])
if not raw then return false end
local connection = cjson.decode(raw)
connection.lastHeartbeatAt = tonumber(ARGV[1])
redis.call("SET", KEYS[1], cjson.encode(connection), "PX", ARGV[2])
for i = 2, #KEYS do redis.call("PEXPIRE", KEYS[i], ARGV[3]) end
return redis.call("GET", KEYS[3])
`;

/** Owns the connection keys in Redis: pending and identified connections. */
@Bean()
export class ConnectionStore {
    @Autowired()
    private configManager!: ConfigManager;

    @Autowired()
    private redisClient!: RedisClient;

    @Autowired()
    private instanceManager!: InstanceManager;

    /** Stores a new connection of this instance as pending – it expires after the identify timeout. */
    public async createPending(connectionId: string, remoteAddress: string): Promise<void> {
        await this.redisClient.transaction((multi: RedisClientTransaction): void => {
            this.addPending(multi, {
                connectionId,
                remoteAddress,
                connectedAt: Date.now(),
                authenticating: false,
                instanceId: this.instanceManager.instanceId,
            });
        });
    }

    /** Marks the pending entry as authenticating; fails if it expired or another IDENTIFY/RESUME runs. */
    public async claimPending(connectionId: string): Promise<ClaimResult> {
        let busy: boolean = false;
        const pending: PendingConnection | null = await this.redisClient.updateJson(
            RedisKeys.gateway.pendingConnection(connectionId),
            pendingConnectionSchema,
            (current: PendingConnection): PendingConnection => {
                busy = current.authenticating;
                return {
                    ...current,
                    authenticating: true,
                };
            },
        );

        if (!pending) return {
            status: "expired",
        };
        if (busy) return {
            status: "busy",
        };
        return {
            status: "claimed",
            pending,
        };
    }

    /** Gives the pending entry back after a failed IDENTIFY/RESUME, so the client can try again. */
    public async releasePending(pending: PendingConnection): Promise<void> {
        await this.redisClient.transaction((multi: RedisClientTransaction): void => {
            this.addPending(multi, {
                ...pending,
                authenticating: false,
            });
        });
    }

    /** Adds the switch pending → identified to a transaction (when a session is created or attached). */
    public addPromotion(
        multi: RedisClientTransaction,
        pending: PendingConnection,
        clientId: string,
        sessionId: string,
    ): void {
        const connection: GatewayConnectionData = {
            connectionId: pending.connectionId,
            sessionId,
            remoteAddress: pending.remoteAddress,
            connectedAt: pending.connectedAt,
            lastHeartbeatAt: Date.now(),
            // IDENTIFY and RESUME run on the instance that has the socket.
            instanceId: this.instanceManager.instanceId,
        };

        multi.del(RedisKeys.gateway.pendingConnection(pending.connectionId));
        multi.set(RedisKeys.gateway.connection(clientId, pending.connectionId), JSON.stringify(connection), {
            expiration: {
                type: "PX",
                value: this.connectionTtlMs(),
            },
        });
    }

    /** Adds the switch back identified → pending to a transaction (RESUME failed after attaching). */
    public addDemotion(multi: RedisClientTransaction, pending: PendingConnection, clientId: string): void {
        multi.del(RedisKeys.gateway.connection(clientId, pending.connectionId));
        this.addPending(multi, {
            ...pending,
            authenticating: false,
        });
    }

    /**
     * Records a heartbeat and keeps connection and session alive; returns the session's last sequence number (null if
     * the connection or the session is gone).
     */
    public async heartbeat(clientId: string, connectionId: string, sessionId: string): Promise<number | null> {
        const sequence: unknown = await this.redisClient.evalScript(
            heartbeatScript,
            [
                RedisKeys.gateway.connection(clientId, connectionId),
                RedisKeys.gateway.session(clientId, sessionId),
                RedisKeys.gateway.sessionSeq(clientId, sessionId),
                RedisKeys.gateway.sessionBuffer(clientId, sessionId),
            ],
            [
                String(Date.now()),
                String(this.connectionTtlMs()),
                String(SessionStore.attachedTtlMs(this.configManager.get().gateway)),
            ],
        );
        return typeof sequence === "string" || typeof sequence === "number" ? Number(sequence) : null;
    }

    /** Pending/identified state of several connections in one round trip. */
    public async getStates(refs: ConnectionRef[]): Promise<ConnectionState[]> {
        if (refs.length === 0) return [];

        const replies: unknown[] = await this.redisClient.pipeline((multi: RedisClientTransaction): void => {
            for (const ref of refs) {
                if (ref.clientId) multi.get(RedisKeys.gateway.connection(ref.clientId, ref.connectionId));
                else multi.exists(RedisKeys.gateway.pendingConnection(ref.connectionId));
            }
        });

        return refs.map((ref: ConnectionRef, index: number): ConnectionState => {
            if (!ref.clientId) return {
                status: "pending",
                exists: Number(replies[index]) > 0,
            };
            return {
                status: "authenticated",
                connection: this.redisClient.parse(replies[index], gatewayConnectionSchema),
            };
        });
    }

    /**
     * The instance of each connection of an app, in one round trip – from the identified record, or from the pending
     * entry while a RESUME promotes it; null if neither exists (or it was written before instances had ids).
     */
    public async getInstanceIds(clientId: string, connectionIds: string[]): Promise<(string | null)[]> {
        if (connectionIds.length === 0) return [];

        const replies: unknown[] = await this.redisClient.pipeline((multi: RedisClientTransaction): void => {
            for (const connectionId of connectionIds) {
                multi.get(RedisKeys.gateway.connection(clientId, connectionId));
                multi.get(RedisKeys.gateway.pendingConnection(connectionId));
            }
        });

        return connectionIds.map((_connectionId: string, index: number): string | null =>
            this.redisClient.parse(replies[index * 2], gatewayConnectionSchema)?.instanceId
            ?? this.redisClient.parse(replies[index * 2 + 1], pendingConnectionSchema)?.instanceId
            ?? null,
        );
    }

    /** Deletes the keys of a closed connection. */
    public async remove(ref: ConnectionRef): Promise<void> {
        await this.redisClient.transaction((multi: RedisClientTransaction): void => this.addRemoval(multi, ref));
    }

    /** Deletes the keys of many connections (shutdown). */
    public async removeAll(refs: ConnectionRef[]): Promise<void> {
        await this.redisClient.pipeline((multi: RedisClientTransaction): void => {
            for (const ref of refs) this.addRemoval(multi, ref);
        });
    }

    /** Adds the deletion of every key of a connection to a transaction. */
    private addRemoval(multi: RedisClientTransaction, ref: ConnectionRef): void {
        multi.del(RedisKeys.gateway.pendingConnection(ref.connectionId));
        if (ref.clientId) multi.del(RedisKeys.gateway.connection(ref.clientId, ref.connectionId));
    }

    /** TTL of an identified connection – two heartbeat intervals. */
    private connectionTtlMs(): number {
        return this.configManager.get().gateway.heartbeatInterval * 2;
    }

    /** Adds the pending entry with the identify timeout as TTL to a transaction. */
    private addPending(multi: RedisClientTransaction, pending: PendingConnection): void {
        multi.set(RedisKeys.gateway.pendingConnection(pending.connectionId), JSON.stringify(pending), {
            expiration: {
                type: "PX",
                value: this.configManager.get().gateway.identifyTimeout,
            },
        });
    }
}
