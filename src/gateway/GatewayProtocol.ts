import z from "zod";
import {EventSubSubscriptionType} from "twitch-dev-types";

/** Opcodes in the order they are used: HELLO → IDENTIFY/RESUME → DISPATCH ↔ HEARTBEAT → RECONNECT/INVALID_SESSION. */
export enum GatewayOpCode {
    Hello = 0,
    Identify = 1,
    Resume = 2,
    Dispatch = 3,
    Heartbeat = 4,
    HeartbeatAck = 5,
    Reconnect = 6,
    InvalidSession = 7,
}

/** Close codes of the gateway (4000–4013), documented on docs.twive.app → eventsub-gateway/reference/close-codes. */
export enum GatewayCloseCode {
    UnknownError = 4000,
    UnknownOpCode = 4001,
    DecodeError = 4002,
    NotAuthenticated = 4003,
    AuthenticationFailed = 4004,
    AlreadyAuthenticated = 4005,
    InvalidSequence = 4006,
    RateLimited = 4007,
    HeartbeatTimeout = 4008,
    InvalidApiVersion = 4009,
    InvalidEvents = 4010,
    SessionReplaced = 4011,
    ReconnectRequested = 4012,
    InvalidShard = 4013,
}

/** Dispatch events of the gateway itself – every EventSub type is dispatched as well. */
export enum GatewayDispatchEvent {
    Ready = "READY",
    Resumed = "RESUMED",
    SubscriptionRevoked = "SUBSCRIPTION_REVOKED",
    SubscriptionFailed = "SUBSCRIPTION_FAILED",
    UserSubscribed = "USER_SUBSCRIBED",
}

/** One frame: opcode, data, sequence number and event name (s and t only for DISPATCH). */
export interface GatewayPayload<D = unknown> {
    op: GatewayOpCode;
    d: D | null;
    s: number | null;
    t: string | null;
}

/** HELLO: how often the client has to send HEARTBEAT. */
export interface GatewayHelloData {
    heartbeatInterval: number;
}

/** INVALID_SESSION: whether RESUME can still work, and why. */
export interface GatewayInvalidSessionData {
    resumable: boolean;
    message: string;
}

/** The part of an application's channels a session gets: channel user id % count == id (IDENTIFY `shard`). */
export interface GatewayShard {
    id: number;
    count: number;
}

/** READY: the new session and everything about the application. */
export interface GatewayReadyData {
    v: number;
    sessionId: string;
    application: {
        clientId: string;
        botUserId: string | null;
        conduitId: string | null;
        accessToken: string;
        // The EventSub types the gateway creates for authorized users, null = everything the scopes allow.
        subscriptionTypes: string[] | null;
    };
    // Only the users of the session's shard.
    authorizedUserIds: string[];
    events: string[] | null;
    // [id, count] as sent in IDENTIFY, null = every channel.
    shard: [number, number] | null;
}

/** RESUMED: the resumed session, how many events were replayed and the current app access token. */
export interface GatewayResumedData {
    sessionId: string;
    replayed: number;
    accessToken: string;
}

/** Every client message: an integer opcode and its data. */
export const gatewayBasePayloadSchema = z.object({
    op: z.number().int(),
    d: z.unknown().optional(),
});

/** Twitch client ids are letters and digits – anything else never reaches a Redis key or a log line. */
export const clientIdPattern: RegExp = /^[a-z0-9]{1,64}$/i;

// Both IDENTIFY and RESUME carry the credentials of the Twitch application.
const credentialsSchema = {
    clientId: z.string().regex(clientIdPattern),
    clientSecret: z.string().min(1).max(128),
} satisfies z.ZodRawShape;

/** IDENTIFY: credentials, optional bot user, event filter and shard. */
export const gatewayIdentifySchema = z.object({
    ...credentialsSchema,
    botUserId: z.string().regex(/^\d{1,20}$/).nullable().optional(),
    events: z.array(z.string().min(1).max(100)).max(250).optional(),
    subscriptionTypes: z.array(z.string().min(1).max(100)).max(250).nullable().optional(),
    // [id, count] – the range is checked by GatewayHandler (4013 instead of a decode error).
    shard: z.tuple([z.number().int(), z.number().int()]).optional(),
});

/** RESUME: credentials, the session and the last sequence number the client received. */
export const gatewayResumeSchema = z.object({
    ...credentialsSchema,
    sessionId: z.uuid(),
    seq: z.number().int().min(0),
});

/** HEARTBEAT: the last sequence number or null. */
export const gatewayHeartbeatSchema = z.number().int().min(0).nullable().optional();

export type GatewayBasePayload = z.infer<typeof gatewayBasePayloadSchema>;
export type GatewayIdentifyData = z.infer<typeof gatewayIdentifySchema>;
export type GatewayResumeData = z.infer<typeof gatewayResumeSchema>;

/** EventSub type to dispatch event name: channel.chat.message → CHANNEL_CHAT_MESSAGE. */
function toDispatchEventName(subscriptionType: string): string {
    return subscriptionType.toUpperCase().replaceAll(".", "_");
}

// Dispatch name → EventSub type of every type the gateway can subscribe to for a user.
const subscriptionTypesByName: Map<string, string> = new Map<string, string>(
    Object.values(EventSubSubscriptionType).map((type: string): [string, string] => [toDispatchEventName(type), type]),
);

/** The EventSub type of dispatch name or type (CHANNEL_CHEER or channel.cheer), null if there is none. */
function toSubscriptionType(name: string): string | null {
    return subscriptionTypesByName.get(toDispatchEventName(name)) ?? null;
}

/**
 * The shard of a channel: its user id modulo the shard count (as BigInt – user ids may exceed 2^53). Without a user id
 * – an event that belongs to no channel – shard 0.
 */
function shardOf(userId: string | null, shardCount: number): number {
    if (userId === null || !/^\d{1,20}$/.test(userId)) return 0;
    return Number(BigInt(userId) % BigInt(shardCount));
}

/** A frame with all four fields. */
function createPayload<D>(
    op: GatewayOpCode,
    d: D | null = null,
    t: string | null = null,
    s: number | null = null,
): GatewayPayload<D> {
    return {op, d, s, t};
}

/**
 * A DISPATCH frame from the already serialized data – the same JSON as JSON.stringify(createPayload(...)), but the
 * event is serialized only once for all sessions instead of once per connection.
 */
function serializeDispatch(eventName: string, dataJson: string, sequence: number | null): string {
    return `{"op":${GatewayOpCode.Dispatch},"d":${dataJson},"s":${sequence === null ? "null" : sequence},"t":${JSON.stringify(eventName)}}`;
}

/** Constants and helpers of the gateway protocol. */
export const GatewayProtocol = {
    version: 1,
    // Highest shard count of IDENTIFY.
    maxShardCount: 256,
    // A close with one of these ends the session, every other close keeps it resumable.
    sessionInvalidatingCloseCodes: new Set<number>([
        1000,
        1001,
        GatewayCloseCode.AuthenticationFailed,
        GatewayCloseCode.InvalidSequence,
        GatewayCloseCode.InvalidApiVersion,
        GatewayCloseCode.InvalidEvents,
        GatewayCloseCode.InvalidShard,
    ]),
    // Not sequenced, never buffered and never filtered.
    lifecycleEvents: new Set<string>([
        GatewayDispatchEvent.Ready,
        GatewayDispatchEvent.Resumed,
    ]),
    // Every name a client may put into the `events` filter of IDENTIFY.
    dispatchEventNames: new Set<string>([
        ...Object.values(EventSubSubscriptionType).map(toDispatchEventName),
        GatewayDispatchEvent.SubscriptionRevoked,
        GatewayDispatchEvent.SubscriptionFailed,
        GatewayDispatchEvent.UserSubscribed,
    ]),
    // Sent for every HEARTBEAT – serialized once.
    heartbeatAckFrame: JSON.stringify(createPayload(GatewayOpCode.HeartbeatAck)),
    toDispatchEventName,
    toSubscriptionType,
    shardOf,
    createPayload,
    serializeDispatch,
} as const;
