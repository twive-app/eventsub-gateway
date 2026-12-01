import {beforeEach, describe, expect, test} from "bun:test";
import {BeanManager} from "@core/bean/BeanManager.ts";
import {ConnectionAuthService} from "@gateway/connection/ConnectionAuthService.ts";
import type {LocalConnection} from "@gateway/connection/ConnectionRegistry.ts";
import type {AttachedSession} from "@gateway/session/SessionStore.ts";
import {provideBean} from "../../../helpers.ts";
import {LoggerMockup} from "../../../mockups/LoggerMockup.ts";

const sessionId: string = "s1";

/** A message this instance sent to another one. */
interface SentMessage {
    instanceId: string;
    type: string;
    data: unknown;
}

describe("ConnectionAuthService", (): void => {
    let service: ConnectionAuthService;
    let logger: LoggerMockup;
    let local: Map<string, LocalConnection>;
    let replaced: string[];
    let sent: SentMessage[];
    let sendFails: boolean;

    /** A socket of this instance holding a session. */
    function socket(connectionId: string, holds: string | null = sessionId): LocalConnection {
        const connection: LocalConnection = {connectionId, sessionId: holds} as unknown as LocalConnection;
        local.set(connectionId, connection);
        return connection;
    }

    /** What RESUME found when it attached the session. */
    function attached(previousConnectionId: string | null, previousInstanceId: string | null): AttachedSession {
        return {
            buffer: [],
            previousConnectionId,
            previousInstanceId,
        };
    }

    beforeEach((): void => {
        logger = new LoggerMockup();
        local = new Map<string, LocalConnection>();
        replaced = [];
        sent = [];
        sendFails = false;
        provideBean("logger", logger);
        provideBean("instanceManager", {
            instanceId: "this",
            send: async (instanceId: string, type: string, data: unknown): Promise<boolean> => {
                if (sendFails) throw new Error("Redis is not connected");
                sent.push({
                    instanceId,
                    type,
                    data,
                });
                return true;
            },
        });
        provideBean("connectionRegistry", {
            get: (connectionId: string): LocalConnection | undefined => local.get(connectionId),
            replaceSession: (connection: LocalConnection): void => {
                replaced.push(connection.connectionId);
            },
        });
        service = new ConnectionAuthService();
    });

    test("the previous connection on this instance is closed with 4011 right away", (): void => {
        socket("old");
        service.replacePreviousConnection(attached("old", "this"), sessionId, socket("new"));

        expect(replaced).toEqual(["old"]);
        expect(sent).toEqual([]);
    });

    test("the previous connection on another instance: that instance is told to close it", (): void => {
        service.replacePreviousConnection(attached("old", "other"), sessionId, socket("new"));

        expect(replaced).toEqual([]);
        expect(sent).toEqual([{instanceId: "other", type: "replace-session", data: {connectionId: "old", sessionId}}]);
    });

    test.each([
        ["no previous connection", attached(null, null)],
        ["the same connection", attached("new", "this")],
        ["an unknown instance", attached("old", null)],
    ])("nothing to close with %s", (_name: string, previous: AttachedSession): void => {
        service.replacePreviousConnection(previous, sessionId, socket("new"));

        expect(replaced).toEqual([]);
        expect(sent).toEqual([]);
    });

    test("if the message can't be sent, it only warns – the old socket gets no events anymore anyway", async (): Promise<void> => {
        sendFails = true;
        service.replacePreviousConnection(attached("old", "other"), sessionId, socket("new"));
        await Bun.sleep(0);

        expect(logger.messages("warn")).toEqual(["Could not tell another instance to close a replaced connection"]);
    });

    test("the receiving instance closes its socket only while it still holds that session", (): void => {
        socket("holds");
        socket("moved-on", "s2");

        service.closeReplacedConnection({connectionId: "holds", sessionId});
        service.closeReplacedConnection({connectionId: "moved-on", sessionId});
        service.closeReplacedConnection({connectionId: "closed-meanwhile", sessionId});

        expect(replaced).toEqual(["holds"]);
    });

    test("every message between instances has its handler", (): void => {
        expect(BeanManager.getHandlerNames("instanceMessage")).toEqual(expect.arrayContaining([
            "replace-session → CONNECTIONAUTHSERVICE.closeReplacedConnection",
        ]));
    });
});
