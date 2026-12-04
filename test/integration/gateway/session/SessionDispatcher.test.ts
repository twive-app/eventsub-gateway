import {afterAll, afterEach, beforeAll, beforeEach, describe, expect, test} from "bun:test";
import {BeanManager} from "@core/bean/BeanManager.ts";
import {InstanceManager} from "@core/instance/InstanceManager.ts";
import {InstanceStore} from "@core/instance/InstanceStore.ts";
import type {MetricsRegistry} from "@core/metrics/MetricsRegistry.ts";
import {RedisPubSubClient} from "@core/redis/RedisPubSubClient.ts";
import type {GatewayPayload, GatewayShard} from "@gateway/GatewayProtocol.ts";
import type {LocalConnection} from "@gateway/connection/ConnectionRegistry.ts";
import {ConnectionStore, type ClaimResult} from "@gateway/connection/ConnectionStore.ts";
import {SessionDispatcher} from "@gateway/session/SessionDispatcher.ts";
import {SessionStore, type GatewaySessionData} from "@gateway/session/SessionStore.ts";
import {provideBean} from "../../../helpers.ts";
import {TestRedis} from "../../TestRedis.ts";

const app: string = "abc";

/** A live connection and the sequence numbers of the frames it was sent. */
interface Client {
    connection: LocalConnection;
    received: number[];
}

describe.skipIf(!TestRedis.available)("SessionDispatcher against Redis", (): void => {
    let redis: TestRedis;
    let connections: ConnectionStore;
    let sessions: SessionStore;
    let dispatcher: SessionDispatcher;
    // Connections the registry knows – a session whose connection is missing here is detached.
    let live: Map<string, Client>;

    /** A session with a live connection. */
    async function connect(
        connectionId: string,
        events: string[] | null = null,
        shard: GatewayShard | null = null,
    ): Promise<Client & {session: GatewaySessionData}> {
        await connections.createPending(connectionId, "203.0.113.5");
        const claim: ClaimResult = await connections.claimPending(connectionId);
        if (claim.status !== "claimed") throw new Error("not claimed");

        const session: GatewaySessionData = await sessions.create(
            app,
            events ? new Set<string>(events) : null,
            claim.pending,
            shard,
        );
        const client: Client = {
            received: [],
            connection: {
                connectionId,
                sessionId: session.sessionId,
                sequence: 0,
                pendingDeliveries: 0,
                delivery: Promise.resolve(),
            } as unknown as LocalConnection,
        };
        live.set(connectionId, client);
        return {...client, session};
    }

    /** Waits until every client got `count` frames (dispatch is fire and forget). */
    async function settle(clients: Client[], count: number): Promise<void> {
        const deadline: number = Date.now() + 2000;
        const waiting: () => boolean = (): boolean =>
            clients.some((client: Client): boolean => client.received.length < count);
        while (waiting() && Date.now() < deadline) await Bun.sleep(5);
        // Anything sent twice would arrive now.
        await Bun.sleep(30);
    }

    beforeAll(async (): Promise<void> => {
        redis = await TestRedis.connect();
    });

    beforeEach((): void => {
        redis.reset();
        live = new Map<string, Client>();
        provideBean("appStore", {getClientIds: async (): Promise<string[]> => []});
        provideBean("instanceManager", {instanceId: "instance-1"});
        connections = new ConnectionStore();
        provideBean("connectionStore", connections);
        sessions = new SessionStore();
        provideBean("sessionStore", sessions);
        provideBean("connectionRegistry", {
            get: (connectionId: string): LocalConnection | undefined => live.get(connectionId)?.connection,
            send: (connection: LocalConnection, frame: GatewayPayload | string): boolean => {
                const payload: GatewayPayload = typeof frame === "string" ? JSON.parse(frame) as GatewayPayload : frame;
                live.get(connection.connectionId)?.received.push(payload.s ?? -1);
                return true;
            },
        });
        dispatcher = new SessionDispatcher();
    });

    afterEach(async (): Promise<void> => {
        await redis.clear();
    });

    afterAll(async (): Promise<void> => {
        await redis.close();
    });

    test("50 events in a row reach every connection once and in order", async (): Promise<void> => {
        const first: Client = await connect("c1");
        const second: Client = await connect("c2");

        for (let i: number = 0; i < 50; i++) dispatcher.dispatch(app, "CHANNEL_CHEER", {i}, null);
        await settle([first, second], 50);

        const expected: number[] = Array.from({length: 50}, (_: unknown, i: number): number => i + 1);
        expect(first.received).toEqual(expected);
        expect(second.received).toEqual(expected);
    });

    test("every shard gets the events of its channels live; an event of no connected shard counts as unrouted", async (): Promise<void> => {
        const zero: Client = await connect("c1", null, {id: 0, count: 2});
        const one: Client = await connect("c2", null, {id: 1, count: 2});
        const metrics: MetricsRegistry = BeanManager.getBean<MetricsRegistry>("MetricsRegistry");
        const unrouted: () => number = (): number => metrics.render([]).split("\n")
            .filter((line: string): boolean => line.startsWith("eventsub_gateway_events_unrouted_total{event=\"CHANNEL_CHEER\"}"))
            .reduce((sum: number, line: string): number => sum + Number(line.split(" ").pop()), 0);
        const before: number = unrouted();

        for (const channel of ["10", "11", "12", "13", "15"]) dispatcher.dispatch(app, "CHANNEL_CHEER", {channel}, channel);
        await settle([zero, one], 2);

        expect(zero.received).toEqual([1, 2]);
        expect(one.received).toEqual([1, 2, 3]);

        live.delete("c1");
        await sessions.destroy(app, zero.connection.sessionId ?? "");
        dispatcher.dispatch(app, "CHANNEL_CHEER", {}, "20");
        await Bun.sleep(50);
        expect(unrouted()).toBe(before + 1);
    });

    test("a connection only gets the events of its filter, numbered without gaps", async (): Promise<void> => {
        const cheers: Client = await connect("c1", ["CHANNEL_CHEER"]);
        for (const event of ["CHANNEL_FOLLOW", "CHANNEL_CHEER", "CHANNEL_FOLLOW", "CHANNEL_CHEER"]) dispatcher.dispatch(app, event, {}, null);
        await settle([cheers], 2);

        expect(cheers.received).toEqual([1, 2]);
    });

    test("a detached session gets nothing live, but finds every event in its replay buffer", async (): Promise<void> => {
        const client: Client & {session: GatewaySessionData} = await connect("c1");
        live.delete("c1");

        for (let i: number = 0; i < 3; i++) dispatcher.dispatch(app, "CHANNEL_CHEER", {i}, null);
        await Bun.sleep(50);

        expect(client.received).toEqual([]);
        const buffered: GatewayPayload[] = await sessions.getBuffered(app, client.session.sessionId, 0, 4);
        expect(buffered.map((payload: GatewayPayload): number | null => payload.s)).toEqual([1, 2, 3]);
    });

    test("a gap – events dispatched while the connection was away – is filled from the buffer first", async (): Promise<void> => {
        const client: Client = await connect("c1");
        dispatcher.dispatch(app, "CHANNEL_CHEER", {}, null);
        await settle([client], 1);

        // Events 2 and 3 arrive while the registry doesn't know the connection (e.g. during a RESUME).
        live.delete("c1");
        dispatcher.dispatch(app, "CHANNEL_CHEER", {}, null);
        dispatcher.dispatch(app, "CHANNEL_CHEER", {}, null);
        await Bun.sleep(50);
        live.set("c1", client);

        dispatcher.dispatch(app, "CHANNEL_CHEER", {}, null);
        await settle([client], 4);

        expect(client.received).toEqual([1, 2, 3, 4]);
    });

    test("after a RESUME with replay nothing is sent twice", async (): Promise<void> => {
        const client: Client = await connect("c1");
        live.delete("c1");
        dispatcher.dispatch(app, "CHANNEL_CHEER", {}, null);
        dispatcher.dispatch(app, "CHANNEL_CHEER", {}, null);
        await Bun.sleep(50);

        // GatewayHandler.resume sent the replay 1–2 and set the sequence.
        client.connection.sequence = 2;
        live.set("c1", client);
        dispatcher.dispatch(app, "CHANNEL_CHEER", {}, null);
        await settle([client], 1);

        expect(client.received).toEqual([3]);
    });
});

/** The beans of one gateway instance and the sockets it has. */
interface TestInstance {
    instanceManager: InstanceManager;
    connections: ConnectionStore;
    sessions: SessionStore;
    dispatcher: SessionDispatcher;
    live: Map<string, Client>;
}

describe.skipIf(!TestRedis.available)("SessionDispatcher across instances", (): void => {
    let redis: TestRedis;
    let pubSub: RedisPubSubClient;

    /**
     * The beans of one instance, each bound to the others of its set. A message from another instance is handled by the
     * bean set registered last – as in a real process, where every class has one bean – so start the receiver last.
     */
    function startInstance(): TestInstance {
        const live: Map<string, Client> = new Map<string, Client>();
        // Every instance has the same cluster protocol – none of them may stop.
        provideBean("processManager", {
            shutdown: (): Promise<void> => Promise.reject(new Error("unexpected shutdown")),
        });
        const instanceManager: InstanceManager = new InstanceManager();
        provideBean("instanceManager", instanceManager);
        const connections: ConnectionStore = new ConnectionStore();
        provideBean("connectionStore", connections);
        const sessions: SessionStore = new SessionStore();
        provideBean("sessionStore", sessions);
        provideBean("connectionRegistry", {
            get: (connectionId: string): LocalConnection | undefined => live.get(connectionId)?.connection,
            send: (connection: LocalConnection, frame: GatewayPayload | string): boolean => {
                const payload: GatewayPayload = typeof frame === "string" ? JSON.parse(frame) as GatewayPayload : frame;
                live.get(connection.connectionId)?.received.push(payload.s ?? -1);
                return true;
            },
        });
        const dispatcher: SessionDispatcher = new SessionDispatcher();
        provideBean("sessionDispatcher", dispatcher);
        for (const bean of [instanceManager, connections, sessions, dispatcher]) BeanManager.triggerGetters("test", bean);
        return {
            instanceManager,
            connections,
            sessions,
            dispatcher,
            live,
        };
    }

    /** A session with a live connection on this instance. */
    async function connect(
        instance: TestInstance,
        connectionId: string,
    ): Promise<Client & {session: GatewaySessionData}> {
        await instance.connections.createPending(connectionId, "203.0.113.5");
        const claim: ClaimResult = await instance.connections.claimPending(connectionId);
        if (claim.status !== "claimed") throw new Error("not claimed");

        const session: GatewaySessionData = await instance.sessions.create(app, null, claim.pending);
        const client: Client = {
            received: [],
            connection: {
                connectionId,
                clientId: app,
                sessionId: session.sessionId,
                sequence: 0,
                pendingDeliveries: 0,
                delivery: Promise.resolve(),
            } as unknown as LocalConnection,
        };
        instance.live.set(connectionId, client);
        return {...client, session};
    }

    /** Waits until the client got `count` frames, then a moment longer for anything sent twice. */
    async function settle(client: Client, count: number): Promise<void> {
        const deadline: number = Date.now() + 3000;
        while (client.received.length < count && Date.now() < deadline) await Bun.sleep(5);
        await Bun.sleep(30);
    }

    beforeAll(async (): Promise<void> => {
        redis = await TestRedis.connect();
    });

    beforeEach((): void => {
        redis.reset();
        pubSub = new RedisPubSubClient();
        provideBean("redisPubSubClient", pubSub);
        provideBean("instanceStore", new InstanceStore());
        provideBean("appStore", {getClientIds: async (): Promise<string[]> => []});
        provideBean("lockService", {});
    });

    afterEach(async (): Promise<void> => {
        pubSub.close();
        await redis.clear();
    });

    afterAll(async (): Promise<void> => {
        await redis.close();
    });

    test("an event dispatched on one instance reaches the socket on the other – once and in order", async (): Promise<void> => {
        const webhooks: TestInstance = startInstance();
        const sockets: TestInstance = startInstance();
        await sockets.instanceManager.register();
        const client: Client = await connect(sockets, "c1");

        for (let i: number = 0; i < 20; i++) webhooks.dispatcher.dispatch(app, "CHANNEL_CHEER", {i}, null);
        await settle(client, 20);

        expect(client.received).toEqual(Array.from({length: 20}, (_: unknown, i: number): number => i + 1));
    });

    test("sockets on both instances get the same events, each from its own instance", async (): Promise<void> => {
        const webhooks: TestInstance = startInstance();
        const local: Client = await connect(webhooks, "c1");
        const sockets: TestInstance = startInstance();
        await sockets.instanceManager.register();
        const remote: Client = await connect(sockets, "c2");

        for (let i: number = 0; i < 5; i++) webhooks.dispatcher.dispatch(app, "CHANNEL_CHEER", {i}, null);
        await settle(local, 5);
        await settle(remote, 5);

        expect(local.received).toEqual([1, 2, 3, 4, 5]);
        expect(remote.received).toEqual([1, 2, 3, 4, 5]);
    });

    test("a lost message – the other instance wasn't listening – arrives with the next heartbeat", async (): Promise<void> => {
        const webhooks: TestInstance = startInstance();
        // Not registered: its inbox has no listener, every message to it is lost.
        const sockets: TestInstance = startInstance();
        const client: Client & {session: GatewaySessionData} = await connect(sockets, "c1");

        for (let i: number = 0; i < 3; i++) webhooks.dispatcher.dispatch(app, "CHANNEL_CHEER", {i}, null);
        await Bun.sleep(50);
        expect(client.received).toEqual([]);

        // The heartbeat reports the session's sequence – GatewayHandler then catches the socket up.
        expect(await sockets.connections.heartbeat(app, "c1", client.session.sessionId)).toBe(3);
        sockets.dispatcher.catchUp(client.connection);
        await settle(client, 3);

        expect(client.received).toEqual([1, 2, 3]);
    });
});
