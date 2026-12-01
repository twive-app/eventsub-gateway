import z from "zod";
import {Autowired, Bean, InstanceMessage} from "@core/bean/BeanDecorators.ts";
import type {ConfigManager} from "@core/config/ConfigManager.ts";
import type {InstanceManager} from "@core/instance/InstanceManager.ts";
import type {Logger} from "@core/logging/Logger.ts";
import type {MetricsRegistry} from "@core/metrics/MetricsRegistry.ts";
import {GatewayCloseCode} from "@gateway/GatewayProtocol.ts";
import type {ConnectionLimitManager} from "@gateway/connection/ConnectionLimitManager.ts";
import type {ConnectionRegistry, LocalConnection, SocketData} from "@gateway/connection/ConnectionRegistry.ts";
import type {ClaimResult, ConnectionStore, PendingConnection} from "@gateway/connection/ConnectionStore.ts";
import type {SessionDispatcher} from "@gateway/session/SessionDispatcher.ts";
import type {AttachedSession} from "@gateway/session/SessionStore.ts";
import type {AppAuthFailureLimiter} from "@twitch/app/AppAuthFailureLimiter.ts";
import type {AppCredentialsResult} from "@twitch/app/AppAuthenticator.ts";

/** Which authentication a metric or log line is about. */
export type AuthenticationOp = "identify" | "resume";

// The message to the instance whose socket held a session that was resumed elsewhere.
const replaceSessionMessage: string = "replace-session";
const replacedSessionSchema = z.object({
    connectionId: z.string(),
    sessionId: z.string(),
});

/** Data of "replace-session": the connection to close with 4011 and the session it must still hold. */
type ReplacedSession = z.infer<typeof replacedSessionSchema>;

/**
 * The steps IDENTIFY and RESUME share: claiming the pending connection, the auth failure limit, rejected credentials,
 * errors, the metric – and handing the session to the connection at the end.
 */
@Bean()
export class ConnectionAuthService {
    @Autowired()
    private configManager!: ConfigManager;

    @Autowired()
    private logger!: Logger;

    @Autowired()
    private metricsRegistry!: MetricsRegistry;

    @Autowired()
    private connectionLimitManager!: ConnectionLimitManager;

    @Autowired()
    private appAuthFailureLimiter!: AppAuthFailureLimiter;

    @Autowired()
    private connectionRegistry!: ConnectionRegistry;

    @Autowired()
    private connectionStore!: ConnectionStore;

    @Autowired()
    private sessionDispatcher!: SessionDispatcher;

    @Autowired()
    private instanceManager!: InstanceManager;

    /** Marks the connection as authenticating while the task runs – the identify timeout doesn't close it meanwhile. */
    public async whileAuthenticating(connection: LocalConnection, task: () => Promise<void>): Promise<void> {
        connection.authenticating = true;
        try {
            await task();
        } finally {
            connection.authenticating = false;
        }
    }

    /**
     * Connections opened before the address hit the auth failure limit – on any instance – must not keep trying either.
     */
    public async closeIfAuthBlocked(connection: LocalConnection): Promise<boolean> {
        await this.appAuthFailureLimiter.checkBlocked(connection.socket.data.remoteAddress);
        const rejection: SocketData["rejection"] = this.connectionLimitManager.getAuthRejection(
            connection.socket.data.remoteAddress,
        );
        if (!rejection) return false;

        this.connectionRegistry.close(connection, rejection.code, rejection.reason);
        return true;
    }

    /** Takes the pending entry of the connection; null if IDENTIFY/RESUME runs already or came too late. */
    public async claimPending(connection: LocalConnection, clientId: string): Promise<PendingConnection | null> {
        let claim: ClaimResult;
        try {
            claim = await this.connectionStore.claimPending(connection.connectionId);
        } catch (error) {
            this.logger.error("AUTH", "IDENTIFY/RESUME failed", {
                app: clientId,
                conn: connection.connectionId,
            }, error);
            this.connectionRegistry.sendInvalidSession(connection, false, "Service temporarily unavailable, try again later");
            return null;
        }

        if (claim.status === "busy") {
            this.connectionRegistry.close(connection, GatewayCloseCode.AlreadyAuthenticated, "Already authenticated");
            return null;
        }

        if (claim.status === "expired") {
            const seconds: number = this.configManager.get().gateway.identifyTimeout / 1000;
            this.connectionRegistry.close(connection, GatewayCloseCode.NotAuthenticated, `You must IDENTIFY or RESUME within ${seconds} seconds`);
            return null;
        }

        return claim.pending;
    }

    /** Wrong credentials close with 4004; a Twitch outage answers INVALID_SESSION instead. */
    public async credentialsNotAccepted(
        connection: LocalConnection,
        pending: PendingConnection,
        result: Exclude<AppCredentialsResult, {status: "valid"}>,
        attempt: AuthenticationOp,
        clientId: string,
    ): Promise<void> {
        this.countAuthentication(attempt, result.status === "invalid" ? "invalid_credentials" : "twitch_unavailable");
        if (result.status === "invalid") {
            this.logger.warn("AUTH", `${attempt.toUpperCase()} rejected: invalid client id or secret (4004)`, {
                app: clientId,
                ip: connection.socket.data.remoteAddress,
            });
            return this.authenticationFailed(connection, "Invalid clientId or clientSecret");
        }

        // A Twitch outage says nothing about the credentials: no 4004, no failed attempt.
        this.logger.warn("AUTH", `${attempt.toUpperCase()} postponed: Twitch unavailable`, {
            app: clientId,
            ip: connection.socket.data.remoteAddress,
        });
        await this.connectionStore.releasePending(pending);
        this.connectionRegistry.sendInvalidSession(connection, false, "Twitch is unavailable, try again later");
    }

    /** Closes with 4004 and counts the attempt for the auth failure limit of the address. */
    public authenticationFailed(connection: LocalConnection, reason: string): void {
        void this.appAuthFailureLimiter.recordFailure(connection.socket.data.remoteAddress);
        this.connectionRegistry.close(connection, GatewayCloseCode.AuthenticationFailed, reason);
    }

    /** INVALID_SESSION for a session that doesn't exist (anymore). */
    public async sessionNotFound(connection: LocalConnection, pending: PendingConnection): Promise<void> {
        this.countAuthentication("resume", "session_not_found");
        await this.connectionStore.releasePending(pending);
        this.connectionRegistry.sendInvalidSession(connection, false, "Session not found or expired, IDENTIFY again");
    }

    /**
     * Sets the session on the connection after READY/RESUMED, then sends what was dispatched to the session meanwhile
     * (after the session existed in Redis or the replay was read, before it was set here).
     */
    public authenticated(connection: LocalConnection, clientId: string, sessionId: string, sequence: number): void {
        connection.clientId = clientId;
        connection.sessionId = sessionId;
        connection.sequence = sequence;
        connection.lastHeartbeatAt = Date.now();
        this.sessionDispatcher.catchUp(connection);
    }

    /**
     * Closes the connection that held the session before this RESUME with 4011 – here, or on the instance that has its
     * socket. If that message is lost, the old socket gets no more events of the session and ends with its heartbeat.
     */
    public replacePreviousConnection(attached: AttachedSession, sessionId: string, connection: LocalConnection): void {
        const {previousConnectionId, previousInstanceId}: AttachedSession = attached;
        if (!previousConnectionId || previousConnectionId === connection.connectionId) return;

        const previous: LocalConnection | undefined = this.connectionRegistry.get(previousConnectionId);
        if (previous) return this.connectionRegistry.replaceSession(previous);
        if (!previousInstanceId || previousInstanceId === this.instanceManager.instanceId) return;

        const replaced: ReplacedSession = {
            connectionId: previousConnectionId,
            sessionId,
        };
        this.instanceManager.send(previousInstanceId, replaceSessionMessage, replaced).catch((error: unknown): void =>
            this.logger.warnThrottled("SESSION", "Could not tell another instance to close a replaced connection", {
                id: sessionId,
                conn: previousConnectionId,
            }, error),
        );
    }

    /** Another instance resumed a session this instance's socket still held: 4011 – if it still holds that session. */
    @InstanceMessage(replaceSessionMessage, replacedSessionSchema)
    public closeReplacedConnection(replaced: ReplacedSession): void {
        const connection: LocalConnection | undefined = this.connectionRegistry.get(replaced.connectionId);
        if (connection?.sessionId === replaced.sessionId) this.connectionRegistry.replaceSession(connection);
    }

    /** Counts an IDENTIFY or RESUME by its outcome. */
    public countAuthentication(op: AuthenticationOp, result: string): void {
        this.metricsRegistry.increment("authentications", "IDENTIFY and RESUME by outcome", {op, result});
    }

    /** Redis failed during IDENTIFY/RESUME: INVALID_SESSION, the client may try again later. */
    public async handleAuthenticationError(
        connection: LocalConnection,
        pending: PendingConnection,
        error: unknown,
        clientId: string,
        op: AuthenticationOp,
    ): Promise<void> {
        this.countAuthentication(op, "error");
        this.logger.error("AUTH", `${op.toUpperCase()} failed`, {
            app: clientId,
            conn: connection.connectionId,
        }, error);

        if (!this.connectionRegistry.isOpen(connection)) return;

        try {
            await this.connectionStore.releasePending(pending);
        } catch {
            // The pending entry expires on its own.
        }

        this.connectionRegistry.sendInvalidSession(connection, false, "Service temporarily unavailable, try again later");
    }
}
