import {
    APIConduitShardTransportMethod,
    APIEndpoint,
    OAuth2Endpoint,
    OAuth2GrantType,
    type EventSubSubscription,
    type RESTGetAuthorizationByUserResponseBody,
    type RESTGetConduitShardsResponseBody,
    type RESTGetConduitsResponseBody,
    type RESTGetEventSubSubscriptionsQueryParams,
    type RESTGetEventSubSubscriptionsResponseBody,
    type RESTGetUsersResponseBody,
    type RESTPatchConduitShardsResponseBody,
    type RESTPostClientCredentialsGrantFlowTokenResponseBody,
    type RESTPostConduitsResponseBody,
    type RESTPostEventSubSubscriptionRequestBody,
    type RESTPostEventSubSubscriptionResponseBody,
} from "twitch-dev-types";
import {Autowired, Bean} from "@core/bean/BeanDecorators.ts";
import {
    HttpError,
    type HttpClient,
    type HttpExchangeRequest,
    type HttpMethod,
    type HttpResponse,
} from "@core/http/HttpClient.ts";
import type {Logger} from "@core/logging/Logger.ts";
import type {MetricsRegistry} from "@core/metrics/MetricsRegistry.ts";
import {TwitchRateLimitHelper, type TwitchRequestPriority} from "@twitch/TwitchRateLimitHelper.ts";
import type {TwitchRateLimiter} from "@twitch/TwitchRateLimiter.ts";

// Twitch's bucket per app is counted by TwitchRateLimiter. A 429 with Ratelimit-Remaining: 0 anyway waits for
// Ratelimit-Reset and tries again: an interactive call a few times, a background call until it goes through.
const maxRateLimitRetries: number = 3;
const maxRateLimitWaitMs: number = 60000;
const rateLimitJitterMs: number = 250;

/** The app a Helix call is made for and who waits for it – every call names its priority. */
interface AppAuth {
    accessToken: string;
    clientId: string;
    priority: TwitchRequestPriority;
}

export type TwitchSubscriptionFilter = Pick<RESTGetEventSubSubscriptionsQueryParams, "user_id" | "type" | "status">;

/** Subscription count and cost of an application – Twitch sends them with every list and create response. */
export type TwitchSubscriptionUsage = Pick<RESTGetEventSubSubscriptionsResponseBody, "total" | "total_cost" | "max_total_cost">;

/** Subscriptions of a list request with the app's usage. */
export interface TwitchSubscriptionList {
    subscriptions: EventSubSubscription[];
    usage: TwitchSubscriptionUsage;
}

/**
 * Every call to the Twitch API (Helix and OAuth) – nothing else talks to Twitch over HTTP. Helix calls go through the
 * app's request bucket (TwitchRateLimiter) with the priority the caller names.
 */
@Bean()
export class TwitchClient {
    @Autowired()
    private httpClient!: HttpClient;

    @Autowired()
    private logger!: Logger;

    @Autowired()
    private metricsRegistry!: MetricsRegistry;

    @Autowired()
    private twitchRateLimiter!: TwitchRateLimiter;

    /** App access token via the client credentials flow – fails if id or secret are wrong. */
    public async requestAppToken(
        clientId: string,
        clientSecret: string,
    ): Promise<RESTPostClientCredentialsGrantFlowTokenResponseBody> {
        // id.twitch.tv has limits of its own – not Helix's bucket; IDENTIFY waits for it.
        return await this.withRateLimit("interactive", (): Promise<RESTPostClientCredentialsGrantFlowTokenResponseBody> =>
            this.httpClient.post<RESTPostClientCredentialsGrantFlowTokenResponseBody>(OAuth2Endpoint.Token, {
                client_id: clientId,
                client_secret: clientSecret,
                grant_type: OAuth2GrantType.ClientCredentials,
            }),
        );
    }

    /** Users by id (used to check the bot user). */
    public async getUsersById(ids: string[], auth: AppAuth): Promise<RESTGetUsersResponseBody> {
        return await this.helix<RESTGetUsersResponseBody>("GET", APIEndpoint.GetUsers, auth, {
            params: {
                id: ids,
            },
        });
    }

    /** All conduits of the application. */
    public async getConduits(auth: AppAuth): Promise<RESTGetConduitsResponseBody> {
        return await this.helix<RESTGetConduitsResponseBody>("GET", APIEndpoint.GetConduits, auth, {});
    }

    /** Shards of a conduit with their callback and status. */
    public async getConduitShards(conduitId: string, auth: AppAuth): Promise<RESTGetConduitShardsResponseBody> {
        return await this.helix<RESTGetConduitShardsResponseBody>("GET", APIEndpoint.GetConduitShards, auth, {
            params: {
                conduit_id: conduitId,
            },
        });
    }

    /** Creates a conduit with one shard. */
    public async createConduit(auth: AppAuth): Promise<RESTPostConduitsResponseBody> {
        return await this.helix<RESTPostConduitsResponseBody>("POST", APIEndpoint.CreateConduits, auth, {
            data: {
                shard_count: 1,
            },
        });
    }

    /** Deletes a conduit (and with it all its subscriptions). */
    public async deleteConduit(conduitId: string, auth: AppAuth): Promise<void> {
        await this.helix<unknown>("DELETE", APIEndpoint.DeleteConduit, auth, {
            params: {
                id: conduitId,
            },
        });
    }

    /** Points shard 0 to the webhook callback – Twitch then verifies the callback with a challenge. */
    public async updateConduitShard(
        conduitId: string,
        callback: string,
        secret: string,
        auth: AppAuth,
    ): Promise<RESTPatchConduitShardsResponseBody> {
        return await this.helix<RESTPatchConduitShardsResponseBody>("PATCH", APIEndpoint.UpdateConduitShards, auth, {
            data: {
                conduit_id: conduitId,
                shards: [
                    {
                        id: "0",
                        transport: {
                            method: APIConduitShardTransportMethod.Webhook,
                            callback,
                            secret,
                        },
                    },
                ],
            },
        });
    }

    /** Creates an EventSub subscription – 409 if it exists already. */
    public async createSubscription(
        subscription: RESTPostEventSubSubscriptionRequestBody,
        auth: AppAuth,
    ): Promise<RESTPostEventSubSubscriptionResponseBody> {
        return await this.helix<RESTPostEventSubSubscriptionResponseBody>(
            "POST",
            APIEndpoint.CreateEventSubSubscription,
            auth,
            {
                data: subscription,
            },
        );
    }

    /** All subscriptions matching the filter, following the pagination. */
    public async getSubscriptions(
        auth: AppAuth,
        filter: TwitchSubscriptionFilter = {},
    ): Promise<EventSubSubscription[]> {
        return (await this.listSubscriptions(auth, filter)).subscriptions;
    }

    /** All subscriptions matching the filter plus the app's count and cost (from the last page). */
    public async listSubscriptions(
        auth: AppAuth,
        filter: TwitchSubscriptionFilter = {},
    ): Promise<TwitchSubscriptionList> {
        const subscriptions: EventSubSubscription[] = [];
        let usage: TwitchSubscriptionUsage = {total: 0, total_cost: 0, max_total_cost: 0};
        let cursor: string | undefined = undefined;

        do {
            const response: RESTGetEventSubSubscriptionsResponseBody = await this.helix(
                "GET",
                APIEndpoint.GetEventSubSubscriptions,
                auth,
                {
                    params: {
                        ...filter,
                        after: cursor,
                    },
                },
            );

            subscriptions.push(...response.data);
            usage = {
                total: response.total,
                total_cost: response.total_cost,
                max_total_cost: response.max_total_cost,
            };

            cursor = response.pagination?.cursor || undefined;
        } while (cursor);

        return {
            subscriptions,
            usage,
        };
    }

    /** Subscription count and cost of the app – only the first page, the totals are the same on every page. */
    public async getSubscriptionUsage(auth: AppAuth): Promise<TwitchSubscriptionUsage> {
        const response: RESTGetEventSubSubscriptionsResponseBody = await this.helix(
            "GET",
            APIEndpoint.GetEventSubSubscriptions,
            auth,
            {},
        );

        return {
            total: response.total,
            total_cost: response.total_cost,
            max_total_cost: response.max_total_cost,
        };
    }

    /** Deletes a subscription. */
    public async deleteSubscription(subscriptionId: string, auth: AppAuth): Promise<void> {
        await this.helix<unknown>("DELETE", APIEndpoint.DeleteEventSubSubscription, auth, {
            params: {
                id: subscriptionId,
            },
        });
    }

    /** Scopes the users have granted the application – at most 10 user ids per request (Twitch's limit). */
    public async getAuthorizations(userIds: string[], auth: AppAuth): Promise<RESTGetAuthorizationByUserResponseBody> {
        return await this.helix<RESTGetAuthorizationByUserResponseBody>("GET", APIEndpoint.GetAuthorizationByUser, auth, {
            params: {
                user_id: userIds,
            },
        });
    }

    /** A Helix call: the points from the app's bucket first, then the request, then the bucket aligned with Twitch. */
    private helix<T>(method: HttpMethod, url: string, auth: AppAuth, request: HttpExchangeRequest): Promise<T> {
        return this.withRateLimit(auth.priority, async (): Promise<T> => {
            await this.twitchRateLimiter.acquire(auth.clientId, auth.priority);
            try {
                const response: HttpResponse<T> = await this.httpClient.exchange<T>(method, url, {
                    ...request,
                    headers: this.headers(auth),
                });
                await this.twitchRateLimiter.sync(auth.clientId, response.headers);
                return response.body;
            } catch (error) {
                if (error instanceof HttpError && error.exchange) {
                    await this.twitchRateLimiter.sync(auth.clientId, error.exchange.responseHeaders);
                }
                throw error;
            }
        });
    }

    /**
     * Sends the request again while Twitch says the app's bucket is empty (429 with Ratelimit-Remaining: 0): an
     * interactive call a few times, a background call until it goes through. Any other error is thrown right away; a
     * wait ends with an error when the gateway shuts down.
     */
    private async withRateLimit<T>(priority: TwitchRequestPriority, send: () => Promise<T>): Promise<T> {
        for (let retry: number = 0; ; retry++) {
            try {
                const result: T = await send();
                this.countRequest("ok");
                return result;
            } catch (error) {
                if (TwitchRateLimitHelper.isAborted(error)) throw error;
                // The HTTP status, or "error" if Twitch couldn't be reached.
                this.countRequest(String(HttpError.statusOf(error) ?? "error"));

                if (!TwitchRateLimitHelper.isRateLimited(error)) throw error;
                if (priority === "interactive" && retry >= maxRateLimitRetries) throw error;

                const waitMs: number = TwitchRateLimitHelper.resetWaitMs(error, maxRateLimitWaitMs)
                    + Math.random() * rateLimitJitterMs;
                this.metricsRegistry.increment("twitch_rate_limit_waits", "Waits for Twitch's request budget (429 without requests left)");
                this.logger.warnThrottled("HTTP", "Twitch rate limit reached, waiting for the reset", {
                    waitMs: Math.round(waitMs),
                    priority,
                });

                await this.twitchRateLimiter.wait(waitMs);
            }
        }
    }

    /** Counts a request to Twitch by its outcome: ok, the HTTP status of an error, or "error". */
    private countRequest(status: string): void {
        this.metricsRegistry.increment("twitch_requests", "Requests to the Twitch API (Helix and OAuth) by outcome", {
            status,
        });
    }

    /** Helix headers for an app access token. */
    private headers(auth: AppAuth): Record<string, string> {
        return {
            "Authorization": `Bearer ${auth.accessToken}`,
            "Client-Id": auth.clientId,
        };
    }
}
