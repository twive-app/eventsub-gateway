import {afterAll, afterEach, beforeAll, beforeEach, describe, expect, test} from "bun:test";
import {InstanceManager} from "@core/instance/InstanceManager.ts";
import {InstanceStore} from "@core/instance/InstanceStore.ts";
import {LockService} from "@core/lock/LockService.ts";
import {LockStore} from "@core/lock/LockStore.ts";
import {RedisKeys} from "@core/redis/RedisKeys.ts";
import {GatewayProtocol, type GatewayPayload, type GatewayShard} from "@gateway/GatewayProtocol.ts";
import {ConnectionStore, type ClaimResult, type PendingConnection} from "@gateway/connection/ConnectionStore.ts";
import {SessionStore, type AttachedSession, type DispatchTarget, type GatewaySessionData} from "@gateway/session/SessionStore.ts";
import {provideBean} from "../../../helpers.ts";
import {TestRedis} from "../../TestRedis.ts";

const app: string = "abc";
// Defaults: heartbeat 41.25 s, resume timeout 120 s → an attached session lives 202.5 s.
const attachedTtl: number = 120000 + 41250 * 2;

describe.skipIf(!TestRedis.available)("SessionStore against Redis", (): void => {
    let redis: TestRedis;
    let connections: ConnectionStore;
    let sessions: SessionStore;
    let clientIds: string[];
    let instances: InstanceStore;

    /** A connection that sent IDENTIFY/RESUME: pending in Redis and claimed. */
    async function claimed(connectionId: string): Promise<PendingConnection> {
        await connections.createPending(connectionId, "203.0.113.5");
        const claim: ClaimResult = await connections.claimPending(connectionId);
        if (claim.status !== "claimed") throw new Error(`could not claim ${connectionId}: ${claim.status}`);
        return claim.pending;
    }

    /** A session identified on this connection. */
    async function identified(
        connectionId: string,
        events: string[] | null = null,
        shard: GatewayShard | null = null,
    ): Promise<GatewaySessionData> {
        return await sessions.create(app, events ? new Set<string>(events) : null, await claimed(connectionId), shard);
    }

    /** The replay buffer as stored. */
    async function buffer(sessionId: string): Promise<GatewayPayload[]> {
        const raw: string[] = await redis.raw.send("LRANGE", [RedisKeys.apps.sessionBuffer(app, sessionId), "0", "-1"]) as string[];
        return raw.map((entry: string): GatewayPayload => JSON.parse(entry) as GatewayPayload);
    }

    /** Dispatches an event (of the channel routingUserId) and returns session → sequence number of every target. */
    async function dispatch(
        eventName: string,
        data: unknown = {},
        routingUserId: string | null = null,
    ): Promise<Record<string, number | null>> {
        const targets: DispatchTarget[] = await sessions.dispatch(app, eventName, JSON.stringify(data), routingUserId);
        return Object.fromEntries(
            targets.map((target: DispatchTarget): [string, number | null] => [target.sessionId, target.sequence]),
        );
    }

    beforeAll(async (): Promise<void> => {
        redis = await TestRedis.connect();
    });

    beforeEach((): void => {
        redis.reset();
        clientIds = [app];
        provideBean("appStore", {getClientIds: async (): Promise<string[]> => clientIds});
        instances = new InstanceStore();
        provideBean("instanceStore", instances);
        provideBean("instanceManager", new InstanceManager());
        provideBean("lockStore", new LockStore());
        provideBean("lockService", new LockService());
        connections = new ConnectionStore();
        provideBean("connectionStore", connections);
        sessions = new SessionStore();
    });

    afterEach(async (): Promise<void> => {
        await redis.clear();
    });

    afterAll(async (): Promise<void> => {
        await redis.close();
    });

    test("create: session, sequence 0 and index entry with the attached TTL; the connection is identified", async (): Promise<void> => {
        const session: GatewaySessionData = await identified("c1", ["CHANNEL_CHEER"]);

        expect(await redis.json(RedisKeys.apps.session(app, session.sessionId))).toMatchObject({clientId: app, events: ["CHANNEL_CHEER"], connectionId: "c1"});
        expect(await redis.raw.get(RedisKeys.apps.sessionSeq(app, session.sessionId))).toBe("0");
        expect(await redis.client.getSetMembers(RedisKeys.apps.sessions(app))).toEqual([session.sessionId]);
        expect(await redis.ttl(RedisKeys.apps.session(app, session.sessionId))).toBeWithin(
            attachedTtl - 2000,
            attachedTtl + 1,
        );

        expect(await redis.exists(RedisKeys.pendingConnection("c1"))).toBe(false);
        expect(await redis.json(RedisKeys.apps.connection(app, "c1"))).toMatchObject({connectionId: "c1", sessionId: session.sessionId});
    });

    test("dispatch with shards: a channel reaches only its shard, an unsharded session gets everything", async (): Promise<void> => {
        const zero: GatewaySessionData = await identified("c1", null, {id: 0, count: 3});
        const one: GatewaySessionData = await identified("c2", null, {id: 1, count: 3});
        const all: GatewaySessionData = await identified("c3");

        // 12826 % 3 = 1, 141981765 % 3 = 0
        expect(await dispatch("CHANNEL_CHEER", {}, "12826")).toEqual({[one.sessionId]: 1, [all.sessionId]: 1});
        expect(await dispatch("CHANNEL_CHEER", {}, "141981765")).toEqual({[zero.sessionId]: 1, [all.sessionId]: 2});
        // 141981764 % 3 = 2 – no session has shard 2, only the unsharded one gets it.
        expect(await dispatch("CHANNEL_CHEER", {}, "141981764")).toEqual({[all.sessionId]: 3});
        // No channel → shard 0.
        expect(await dispatch("DROP_ENTITLEMENT_GRANT")).toEqual({[zero.sessionId]: 2, [all.sessionId]: 4});
        // READY/RESUMED never pass through a shard.
        expect(Object.keys(await dispatch("RESUMED", {}, "12826")).sort()).toEqual([zero.sessionId, one.sessionId, all.sessionId].sort());

        expect(await buffer(one.sessionId)).toHaveLength(1);
        expect(await redis.json(RedisKeys.apps.session(app, one.sessionId))).toMatchObject({shard: {id: 1, count: 3}});
    });

    test("dispatch with shards: user ids beyond 2^53, shards and the event filter together, several shard counts", async (): Promise<void> => {
        const big: GatewaySessionData = await identified("c1", null, {id: Number(18446744073709551615n % 7n), count: 7});
        const cheersOfOne: GatewaySessionData = await identified("c2", ["CHANNEL_CHEER"], {id: 1, count: 2});
        const sixOfOne: GatewaySessionData = await identified("c3", null, {id: 1, count: 6});

        // 2^64 - 1 % 7 = 1 (big), % 2 = 1 (but cheersOfOne only wants cheers), % 6 = 3 (not sixOfOne).
        expect(await dispatch("CHANNEL_FOLLOW", {}, "18446744073709551615")).toEqual({[big.sessionId]: 1});
        // 7 % 2 = 1 and 7 % 6 = 1 – both counts at once, as while changing the number of shards; 7 % 7 = 0.
        expect(await dispatch("CHANNEL_CHEER", {}, "7")).toEqual({[cheersOfOne.sessionId]: 1, [sixOfOne.sessionId]: 1});
    });

    test("dispatch: own sequence numbers per session, the event filter and the replay buffer", async (): Promise<void> => {
        const all: GatewaySessionData = await identified("c1");
        const cheers: GatewaySessionData = await identified("c2", ["CHANNEL_CHEER"]);

        expect(await dispatch("CHANNEL_FOLLOW")).toEqual({[all.sessionId]: 1});
        expect(await dispatch("CHANNEL_CHEER", {bits: 100})).toEqual({[all.sessionId]: 2, [cheers.sessionId]: 1});

        expect((await buffer(all.sessionId)).map((payload: GatewayPayload): string | null => payload.t)).toEqual(["CHANNEL_FOLLOW", "CHANNEL_CHEER"]);
        // Byte for byte what the connection is sent live.
        const [stored]: string[] = await redis.raw.send("LRANGE", [RedisKeys.apps.sessionBuffer(app, cheers.sessionId), "0", "-1"]) as string[];
        expect(stored).toBe(GatewayProtocol.serializeDispatch("CHANNEL_CHEER", JSON.stringify({bits: 100}), 1));
    });

    test("the replay buffer keeps the last GATEWAY_REPLAY_BUFFER_SIZE events and the session's TTL", async (): Promise<void> => {
        redis.configure({GATEWAY_REPLAY_BUFFER_SIZE: "3"});
        const session: GatewaySessionData = await identified("c1");
        for (let i: number = 0; i < 5; i++) await dispatch("CHANNEL_CHEER", {i});

        const sequences: (number | null)[] = (await buffer(session.sessionId))
            .map((payload: GatewayPayload): number | null => payload.s);
        expect(sequences).toEqual([3, 4, 5]);
        expect(await redis.ttl(RedisKeys.apps.sessionBuffer(app, session.sessionId))).toBeWithin(
            attachedTtl - 2000,
            attachedTtl + 1,
        );
        // Too far behind: RESUME from 1 isn't possible anymore.
        expect(SessionStore.getReplay(await buffer(session.sessionId), 1, 5)).toBeNull();
    });

    test("READY and RESUMED: no sequence number, no buffer, no filter", async (): Promise<void> => {
        const cheers: GatewaySessionData = await identified("c1", ["CHANNEL_CHEER"]);

        expect(await dispatch("RESUMED")).toEqual({[cheers.sessionId]: null});
        expect(await buffer(cheers.sessionId)).toEqual([]);
        expect(await redis.raw.get(RedisKeys.apps.sessionSeq(app, cheers.sessionId))).toBe("0");
    });

    test("an expired session is dropped from the index by the next dispatch", async (): Promise<void> => {
        const expired: GatewaySessionData = await identified("c1");
        const alive: GatewaySessionData = await identified("c2");
        await redis.raw.del(RedisKeys.apps.session(app, expired.sessionId));

        expect(await dispatch("CHANNEL_CHEER")).toEqual({[alive.sessionId]: 1});
        expect(await redis.client.getSetMembers(RedisKeys.apps.sessions(app))).toEqual([alive.sessionId]);
    });

    test("detach: the session waits for RESUME with the resume timeout and keeps buffering", async (): Promise<void> => {
        const session: GatewaySessionData = await identified("c1");
        await sessions.detach(app, session.sessionId, "c1");

        const sessionKey: string = RedisKeys.apps.session(app, session.sessionId);
        expect(await redis.json(sessionKey)).toMatchObject({connectionId: null, events: null});
        for (const key of [sessionKey, RedisKeys.apps.sessionSeq(app, session.sessionId)]) {
            expect(await redis.ttl(key)).toBeWithin(118000, 120001);
        }

        const targets: DispatchTarget[] = await sessions.dispatch(app, "CHANNEL_CHEER", "{}");
        // The instance stays in the record – without a connection it addresses nothing.
        expect(targets).toEqual([{sessionId: session.sessionId, connectionId: "", instanceId: expect.any(String), sequence: 1}]);
        expect(await buffer(session.sessionId)).toHaveLength(1);
    });

    test("detach of a connection that no longer owns the session changes nothing", async (): Promise<void> => {
        const session: GatewaySessionData = await identified("c1");
        await sessions.detach(app, session.sessionId, "c-old");

        expect(await redis.json(RedisKeys.apps.session(app, session.sessionId))).toMatchObject({connectionId: "c1"});
        expect(await redis.ttl(RedisKeys.apps.session(app, session.sessionId))).toBeGreaterThan(120001);
    });

    test("with GATEWAY_RESUME_TIMEOUT=0 detach ends the session right away", async (): Promise<void> => {
        redis.configure({GATEWAY_RESUME_TIMEOUT: "0"});
        const session: GatewaySessionData = await identified("c1");
        await sessions.detach(app, session.sessionId, "c1");

        expect(await redis.exists(RedisKeys.apps.session(app, session.sessionId))).toBe(false);
        expect(await redis.exists(RedisKeys.apps.sessionSeq(app, session.sessionId))).toBe(false);
        expect(await redis.client.getSetMembers(RedisKeys.apps.sessions(app))).toEqual([]);
    });

    test("endConnection: the connection keys are gone, the session waits for RESUME – or ends with a session-ending close", async (): Promise<void> => {
        const resumable: GatewaySessionData = await identified("c1");
        const ended: GatewaySessionData = await identified("c2");

        await sessions.endConnection({connectionId: "c1", clientId: app, sessionId: resumable.sessionId}, false);
        await sessions.endConnection({connectionId: "c2", clientId: app, sessionId: ended.sessionId}, true);

        expect(await redis.exists(RedisKeys.apps.connection(app, "c1"))).toBe(false);
        expect(await redis.exists(RedisKeys.apps.connection(app, "c2"))).toBe(false);
        expect(await redis.json(RedisKeys.apps.session(app, resumable.sessionId))).toMatchObject({
            connectionId: null,
        });
        expect(await redis.exists(RedisKeys.apps.session(app, ended.sessionId))).toBe(false);
        expect(await redis.client.getSetMembers(RedisKeys.apps.sessions(app))).toEqual([resumable.sessionId]);
    });

    test("endConnection of a connection whose session was resumed elsewhere leaves the session alone", async (): Promise<void> => {
        const session: GatewaySessionData = await identified("c1");
        await sessions.endConnection({connectionId: "c-old", clientId: app, sessionId: session.sessionId}, true);

        expect(await redis.json(RedisKeys.apps.session(app, session.sessionId))).toMatchObject({connectionId: "c1"});
    });

    test("endConnections (shutdown): every session waits for RESUME, no connection key is left", async (): Promise<void> => {
        const first: GatewaySessionData = await identified("c1");
        const second: GatewaySessionData = await identified("c2");
        await connections.createPending("c3", "203.0.113.5");

        await sessions.endConnections([
            {connectionId: "c1", clientId: app, sessionId: first.sessionId},
            {connectionId: "c2", clientId: app, sessionId: second.sessionId},
            {connectionId: "c3", clientId: null, sessionId: null},
        ]);

        for (const session of [first, second]) {
            expect(await redis.json(RedisKeys.apps.session(app, session.sessionId))).toMatchObject({
                connectionId: null,
            });
        }
        expect(await redis.exists(RedisKeys.apps.connection(app, "c1"))).toBe(false);
        expect(await redis.exists(RedisKeys.pendingConnection("c3"))).toBe(false);
    });

    test("attach (RESUME): the new connection takes over and gets the buffer and the previous connection", async (): Promise<void> => {
        const session: GatewaySessionData = await identified("c1");
        await dispatch("CHANNEL_CHEER", {n: 1});
        await dispatch("CHANNEL_CHEER", {n: 2});
        await sessions.detach(app, session.sessionId, "c1");

        const attached: AttachedSession | null = await sessions.attach(app, session.sessionId, await claimed("c2"));

        expect(attached?.previousConnectionId).toBeNull();
        expect(attached?.buffer.map((payload: GatewayPayload): unknown => payload.d)).toEqual([{n: 1}, {n: 2}]);
        expect(await redis.json(RedisKeys.apps.session(app, session.sessionId))).toMatchObject({connectionId: "c2"});
        // Back to the TTL of an attached session, and c2 is identified.
        expect(await redis.ttl(RedisKeys.apps.session(app, session.sessionId))).toBeWithin(
            attachedTtl - 2000,
            attachedTtl + 1,
        );
        expect(await redis.exists(RedisKeys.apps.connection(app, "c2"))).toBe(true);
        expect(await redis.exists(RedisKeys.pendingConnection("c2"))).toBe(false);
    });

    test("attach while the old connection still holds the session names it, so it can be replaced", async (): Promise<void> => {
        const session: GatewaySessionData = await identified("c1");
        const attached: AttachedSession | null = await sessions.attach(app, session.sessionId, await claimed("c2"));

        expect(attached?.previousConnectionId).toBe("c1");
        // The old connection can't end the session anymore – it belongs to c2 now.
        await sessions.destroyOwned(app, session.sessionId, "c1");
        expect(await redis.exists(RedisKeys.apps.session(app, session.sessionId))).toBe(true);
    });

    test("attach of an unknown session is null", async (): Promise<void> => {
        expect(await sessions.attach(app, crypto.randomUUID(), await claimed("c1"))).toBeNull();
    });

    test("abandonResume: the session is gone, the connection is pending again and may IDENTIFY", async (): Promise<void> => {
        const session: GatewaySessionData = await identified("c1");
        await sessions.detach(app, session.sessionId, "c1");
        const pending: PendingConnection = await claimed("c2");
        await sessions.attach(app, session.sessionId, pending);

        await sessions.abandonResume(app, session.sessionId, pending);

        expect(await redis.exists(RedisKeys.apps.session(app, session.sessionId))).toBe(false);
        expect(await redis.client.getSetMembers(RedisKeys.apps.sessions(app))).toEqual([]);
        expect(await redis.exists(RedisKeys.apps.connection(app, "c2"))).toBe(false);
        expect((await connections.claimPending("c2")).status).toBe("claimed");
    });

    test("hasSessions: false once every session expired – and the index is cleaned up", async (): Promise<void> => {
        const session: GatewaySessionData = await identified("c1");
        expect(await sessions.hasSessions(app)).toBe(true);

        await redis.raw.del(RedisKeys.apps.session(app, session.sessionId));
        expect(await sessions.hasSessions(app)).toBe(false);
        expect(await redis.client.getSetMembers(RedisKeys.apps.sessions(app))).toEqual([]);
    });

    /** Makes the connection's record say it belongs to another instance. */
    async function ownedBy(connectionId: string, instanceId: string): Promise<void> {
        const key: string = RedisKeys.apps.connection(app, connectionId);
        const record: Record<string, unknown> | null = await redis.json<Record<string, unknown>>(key);
        await redis.raw.send("SET", [key, JSON.stringify({...record, instanceId}), "KEEPTTL"]);
    }

    /** The connection the session is attached to, null if detached. */
    async function attachedTo(session: GatewaySessionData): Promise<string | null> {
        const stored: GatewaySessionData | null = await redis.json(RedisKeys.apps.session(app, session.sessionId));
        return stored?.connectionId ?? null;
    }

    test("on startup the sessions of the previous run are detached, so their clients can RESUME", async (): Promise<void> => {
        const session: GatewaySessionData = await identified("c1");
        // Its process stopped – its sign of life is gone.
        await ownedBy("c1", "previous-run");

        // A new process: once Redis is reachable (@OnRedisReady), its SessionStore detaches the old sessions.
        await new SessionStore().detachPreviousRun();

        expect(await redis.json(RedisKeys.apps.session(app, session.sessionId))).toMatchObject({connectionId: null});
        expect(redis.logger.messages("success")).toContain("Sessions of instances that are gone detached, clients can RESUME");
    });

    test("only the sessions of instances that are gone are detached – another running instance keeps its own", async (): Promise<void> => {
        const onOther: GatewaySessionData = await identified("c1");
        const onGone: GatewaySessionData = await identified("c2");
        const withoutRecord: GatewaySessionData = await identified("c3");
        const onThis: GatewaySessionData = await identified("c4");
        await instances.markAlive({instanceId: "other", startedAt: 1, protocol: 1}, 15000);
        await ownedBy("c1", "other");
        await ownedBy("c2", "gone");
        await redis.raw.del(RedisKeys.apps.connection(app, "c3"));

        await sessions.detachDeadInstances();

        expect(await attachedTo(onOther)).toBe("c1");
        expect(await attachedTo(onGone)).toBeNull();
        expect(await attachedTo(withoutRecord)).toBeNull();
        expect(await attachedTo(onThis)).toBe("c4");
    });

    test("a session in the middle of a RESUME stays attached – the pending entry tells its instance", async (): Promise<void> => {
        const session: GatewaySessionData = await identified("c1");
        // RESUME on c2: the session already points to c2, the promotion of c2's pending entry hasn't run yet.
        await sessions.detach(app, session.sessionId, "c1");
        await connections.createPending("c2", "203.0.113.5");
        const key: string = RedisKeys.apps.session(app, session.sessionId);
        const stored: GatewaySessionData | null = await redis.json(key);
        await redis.raw.send("SET", [key, JSON.stringify({...stored, connectionId: "c2"}), "KEEPTTL"]);

        await sessions.detachDeadInstances();

        expect(await attachedTo(session)).toBe("c2");
    });

    test("the periodic run is skipped while another instance runs it", async (): Promise<void> => {
        const session: GatewaySessionData = await identified("c1");
        await ownedBy("c1", "gone");
        await new LockStore().acquire(["job", "session-detach"], "other:token", 30000);

        await sessions.detachDeadInstances();

        expect(await attachedTo(session)).toBe("c1");
    });
});
