import {Autowired, Bean} from "@core/bean/BeanDecorators.ts";
import type {Logger} from "@core/logging/Logger.ts";
import {OpCode} from "@gateway/GatewayBeanDecorators.ts";
import {
    GatewayCloseCode,
    GatewayDispatchEvent,
    gatewayHeartbeatSchema,
    gatewayIdentifySchema,
    GatewayOpCode,
    GatewayProtocol,
    gatewayResumeSchema,
    type GatewayIdentifyData,
    type GatewayPayload,
    type GatewayReadyData,
    type GatewayResumeData,
    type GatewayResumedData,
    type GatewayShard,
} from "@gateway/GatewayProtocol.ts";
import type {ConnectionAuthService} from "@gateway/connection/ConnectionAuthService.ts";
import type {ConnectionRegistry, LocalConnection} from "@gateway/connection/ConnectionRegistry.ts";
import type {ConnectionStore, PendingConnection} from "@gateway/connection/ConnectionStore.ts";
import type {SessionDispatcher} from "@gateway/session/SessionDispatcher.ts";
import {SessionStore, type AttachedSession, type GatewaySessionData} from "@gateway/session/SessionStore.ts";
import type {AppAuthenticator, AppCredentialsResult, ClientCredentials} from "@twitch/app/AppAuthenticator.ts";
import type {AppBotUserService, BotUserUpdate} from "@twitch/app/AppBotUserService.ts";
import type {AppSetupService} from "@twitch/app/AppSetupService.ts";
import type {App, AppStore} from "@twitch/app/AppStore.ts";
import type {EventSubScopeService} from "@twitch/eventsub/EventSubScopeService.ts";

/**
 * Handles the client opcodes (@OpCode): HEARTBEAT, IDENTIFY (new session) and RESUME (continue a session) – the steps
 * both share are in ConnectionAuthService.
 */
@Bean()
export class GatewayHandler {
    @Autowired()
    private logger!: Logger;

    @Autowired()
    private connectionAuthService!: ConnectionAuthService;

    @Autowired()
    private connectionRegistry!: ConnectionRegistry;

    @Autowired()
    private connectionStore!: ConnectionStore;

    @Autowired()
    private sessionStore!: SessionStore;

    @Autowired()
    private sessionDispatcher!: SessionDispatcher;

    @Autowired()
    private appAuthenticator!: AppAuthenticator;

    @Autowired()
    private appBotUserService!: AppBotUserService;

    @Autowired()
    private appSetupService!: AppSetupService;

    @Autowired()
    private appStore!: AppStore;

    @Autowired()
    private eventSubScopeService!: EventSubScopeService;

    /**
     * Answers with HEARTBEAT_ACK and keeps connection and session alive (timeout in memory, TTLs in Redis). If the
     * session got events this socket never saw – a message from another instance was lost – they are sent now.
     */
    @OpCode(GatewayOpCode.Heartbeat, gatewayHeartbeatSchema)
    public heartbeat(connection: LocalConnection): void {
        this.connectionRegistry.send(connection, GatewayProtocol.heartbeatAckFrame);

        if (!connection.clientId || !connection.sessionId) return;
        connection.lastHeartbeatAt = Date.now();
        this.connectionStore.heartbeat(
            connection.clientId,
            connection.connectionId,
            connection.sessionId,
        ).then((sequence: number | null): void => {
            if (sequence !== null && sequence > connection.sequence) this.sessionDispatcher.catchUp(connection);
        }).catch((error: unknown): void =>
            this.logger.warnThrottled("CONNECTION", "Could not record a heartbeat", undefined, error),
        );
    }

    /** IDENTIFY: checks the credentials, sets up the app (conduit, subscriptions) and creates a session → READY. */
    @OpCode(GatewayOpCode.Identify, gatewayIdentifySchema)
    public async identify(connection: LocalConnection, data: GatewayIdentifyData): Promise<void> {
        if (connection.clientId) return this.connectionRegistry.close(connection, GatewayCloseCode.AlreadyAuthenticated, "Already authenticated");
        if (await this.connectionAuthService.closeIfAuthBlocked(connection)) return;

        let events: Set<string> | null = null;
        if (data.events) {
            events = new Set<string>(data.events.map(GatewayProtocol.toDispatchEventName));
            const invalid: string[] = [...events].filter((event: string): boolean =>
                !GatewayProtocol.dispatchEventNames.has(event),
            );

            if (invalid.length > 0) {
                return this.connectionRegistry.close(connection, GatewayCloseCode.InvalidEvents, `Unknown events: ${invalid.slice(0, 5).join(", ")}`);
            }
        }

        // subscriptionTypes: undefined keeps the stored ones, null allows every type, a list only these (as EventSub
        // types).
        let subscriptionTypes: string[] | null | undefined = data.subscriptionTypes;
        if (data.subscriptionTypes) {
            const types: (string | null)[] = data.subscriptionTypes.map(GatewayProtocol.toSubscriptionType);
            // Unknown, or a type the gateway never creates for a user (e.g. channel.raid) – listing it would change
            // nothing.
            const invalid: string[] = data.subscriptionTypes.filter((_name: string, index: number): boolean => {
                const type: string | null = types[index];
                return type === null || !this.eventSubScopeService.isCreatedForAuthorizedUsers(type);
            });
            if (invalid.length > 0) {
                return this.connectionRegistry.close(connection, GatewayCloseCode.InvalidEvents, `Invalid subscription types: ${invalid.slice(0, 5).join(", ")}`);
            }
            subscriptionTypes = [...new Set<string>(types as string[])].sort();
        }

        let shard: GatewayShard | null = null;
        if (data.shard) {
            const [id, count]: [number, number] = data.shard;
            if (count < 1 || count > GatewayProtocol.maxShardCount || id < 0 || id >= count) {
                return this.connectionRegistry.close(connection, GatewayCloseCode.InvalidShard, `Invalid shard [${id}, ${count}]: needs 0 ≤ id < count ≤ ${GatewayProtocol.maxShardCount}`);
            }
            shard = {
                id,
                count,
            };
        }

        await this.connectionAuthService.whileAuthenticating(connection, (): Promise<void> =>
            this.runIdentify(connection, data, events, subscriptionTypes, shard),
        );
    }

    /** IDENTIFY after the checks: claim, credentials, bot, subscription types, setup, session, READY. */
    private async runIdentify(
        connection: LocalConnection,
        data: GatewayIdentifyData,
        events: Set<string> | null,
        subscriptionTypes: string[] | null | undefined,
        shard: GatewayShard | null,
    ): Promise<void> {
        // Claim the pending connection so a second IDENTIFY/RESUME on it can't run in parallel.
        const pending: PendingConnection | null = await this.connectionAuthService.claimPending(
            connection,
            data.clientId,
        );
        if (!pending) return;

        try {
            const result: AppCredentialsResult = await this.appAuthenticator.getCredentials(
                data.clientId,
                data.clientSecret,
            );
            if (!this.connectionRegistry.isOpen(connection)) return;
            if (result.status !== "valid") return await this.connectionAuthService.credentialsNotAccepted(
                connection,
                pending,
                result,
                "identify",
                data.clientId,
            );

            const credentials: ClientCredentials = result.credentials;
            // The bot first, so the setup already restores the subscriptions with the right bot.
            const botUser: BotUserUpdate | null = await this.appBotUserService.updateBotUser(
                data.clientId,
                data.botUserId,
                credentials.accessToken,
            );
            if (!botUser) {
                this.connectionAuthService.countAuthentication("identify", "invalid_bot");
                this.logger.warn("AUTH", "IDENTIFY rejected: unknown botUserId (4004)", {
                    app: data.clientId,
                    botUser: data.botUserId,
                    ip: connection.socket.data.remoteAddress,
                });
                return this.connectionAuthService.authenticationFailed(connection, "Invalid botUserId");
            }

            const subscriptionTypesChanged: boolean = await this.appSetupService.updateSubscriptionTypes(
                data.clientId,
                subscriptionTypes,
            );
            const app: App | null = await this.appSetupService.setupApplication(
                data.clientId,
                credentials,
                botUser,
                subscriptionTypesChanged,
            );
            if (!this.connectionRegistry.isOpen(connection)) return;

            if (!app) {
                this.connectionAuthService.countAuthentication("identify", "setup_failed");
                await this.connectionStore.releasePending(pending);
                return this.connectionRegistry.sendInvalidSession(connection, false, "Could not set up EventSub for this application, try again later");
            }

            // A shard only learns the users of its own channels.
            const authorizedUserIds: string[] = (await this.appStore.getAuthorizedUsers(app.clientId))
                .filter((userId: string): boolean =>
                    !shard || GatewayProtocol.shardOf(userId, shard.count) === shard.id,
                );
            const session: GatewaySessionData = await this.sessionStore.create(app.clientId, events, pending, shard);

            // The client left while the setup ran – drop the session right away.
            if (!this.connectionRegistry.isOpen(connection)) {
                await this.sessionStore.endConnection({
                    connectionId: connection.connectionId,
                    clientId: app.clientId,
                    sessionId: session.sessionId,
                }, true);
                return this.logger.debug("SESSION", "Client left during IDENTIFY, session discarded", {
                    id: session.sessionId,
                    app: app.clientId,
                    conn: connection.connectionId,
                });
            }

            const ready: GatewayPayload<GatewayReadyData> = GatewayProtocol.createPayload(GatewayOpCode.Dispatch, {
                v: GatewayProtocol.version,
                sessionId: session.sessionId,
                application: {
                    clientId: app.clientId,
                    botUserId: app.botUserId,
                    conduitId: app.conduitId,
                    accessToken: credentials.accessToken,
                    subscriptionTypes: app.subscriptionTypes,
                },
                authorizedUserIds,
                events: session.events,
                shard: shard ? [shard.id, shard.count] : null,
            }, GatewayDispatchEvent.Ready);
            this.connectionRegistry.send(connection, ready);

            this.connectionAuthService.authenticated(connection, app.clientId, session.sessionId, 0);

            this.connectionAuthService.countAuthentication("identify", "ok");
            this.logger.success("SESSION", "Identified", {
                id: session.sessionId,
                app: app.clientId,
                conn: connection.connectionId,
                ...shard ? {shard: `${shard.id}/${shard.count}`} : {},
            });
        } catch (error) {
            await this.connectionAuthService.handleAuthenticationError(
                connection,
                pending,
                error,
                data.clientId,
                "identify",
            );
        }
    }

    /** RESUME: checks the credentials, attaches the session to this connection and replays the missed events. */
    @OpCode(GatewayOpCode.Resume, gatewayResumeSchema)
    public async resume(connection: LocalConnection, data: GatewayResumeData): Promise<void> {
        if (connection.clientId) return this.connectionRegistry.close(connection, GatewayCloseCode.AlreadyAuthenticated, "Already authenticated");
        if (await this.connectionAuthService.closeIfAuthBlocked(connection)) return;

        await this.connectionAuthService.whileAuthenticating(connection, (): Promise<void> =>
            this.runResume(connection, data),
        );
    }

    /** RESUME after the checks: claim, credentials, attach, replay, RESUMED. */
    private async runResume(connection: LocalConnection, data: GatewayResumeData): Promise<void> {
        const pending: PendingConnection | null = await this.connectionAuthService.claimPending(
            connection,
            data.clientId,
        );
        if (!pending) return;

        try {
            const result: AppCredentialsResult = await this.appAuthenticator.getCredentials(
                data.clientId,
                data.clientSecret,
            );
            if (!this.connectionRegistry.isOpen(connection)) return;
            if (result.status !== "valid") return await this.connectionAuthService.credentialsNotAccepted(
                connection,
                pending,
                result,
                "resume",
                data.clientId,
            );

            const sequence: number | null = await this.sessionStore.getSequence(data.clientId, data.sessionId);
            if (sequence === null) return await this.connectionAuthService.sessionNotFound(connection, pending);

            // The client claims events the session never sent – the session can't be trusted anymore.
            if (data.seq > sequence) {
                this.connectionAuthService.countAuthentication("resume", "invalid_sequence");
                await this.sessionStore.destroy(data.clientId, data.sessionId);
                return this.connectionRegistry.close(connection, GatewayCloseCode.InvalidSequence, "Invalid sequence");
            }

            const attached: AttachedSession | null = await this.sessionStore.attach(
                data.clientId,
                data.sessionId,
                pending,
            );
            if (!attached) return await this.connectionAuthService.sessionNotFound(connection, pending);

            // null = the buffer no longer reaches back to seq.
            const replay: GatewayPayload[] | null = SessionStore.getReplay(attached.buffer, data.seq, sequence);
            if (!replay) {
                this.connectionAuthService.countAuthentication("resume", "replay_too_old");
                await this.sessionStore.abandonResume(data.clientId, data.sessionId, pending);
                return this.connectionRegistry.sendInvalidSession(connection, false, "Too many missed events to resume, IDENTIFY again");
            }

            if (!this.connectionRegistry.isOpen(connection)) {
                return await this.sessionStore.endConnection({
                    connectionId: connection.connectionId,
                    clientId: data.clientId,
                    sessionId: data.sessionId,
                }, false);
            }

            // The session may still be attached elsewhere: that connection is closed with 4011.
            this.connectionAuthService.replacePreviousConnection(attached, data.sessionId, connection);

            for (const payload of replay) this.connectionRegistry.send(connection, payload);

            // The current app access token – RESUME may have renewed it (see AppTokenRenewalService).
            const resumed: GatewayPayload<GatewayResumedData> = GatewayProtocol.createPayload(GatewayOpCode.Dispatch, {
                sessionId: data.sessionId,
                replayed: replay.length,
                accessToken: result.credentials.accessToken,
            }, GatewayDispatchEvent.Resumed);
            this.connectionRegistry.send(connection, resumed);

            this.connectionAuthService.authenticated(
                connection,
                data.clientId,
                data.sessionId,
                replay.at(-1)?.s ?? data.seq,
            );

            this.connectionAuthService.countAuthentication("resume", "ok");
            this.logger.success("SESSION", "Resumed", {
                id: data.sessionId,
                app: data.clientId,
                conn: connection.connectionId,
                replayed: replay.length,
            });
        } catch (error) {
            await this.connectionAuthService.handleAuthenticationError(
                connection,
                pending,
                error,
                data.clientId,
                "resume",
            );
        }
    }
}
