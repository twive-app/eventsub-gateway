import type {ZodType} from "zod";
import {Bean} from "@core/bean/BeanDecorators.ts";

export type HttpMethod = "GET" | "POST" | "PUT" | "DELETE" | "PATCH";

/** The request behind an HttpError and the response headers – for the error log (secrets are redacted there). */
export interface HttpExchange {
    requestHeaders: Record<string, string>;
    requestBody: unknown;
    responseHeaders: Record<string, string>;
}

/** A response with a non-2xx status, with the parsed response body. */
export class HttpError extends Error {
    public constructor(
        public readonly status: number,
        public readonly method: HttpMethod,
        public readonly url: string,
        public readonly body: unknown,
        public readonly exchange?: HttpExchange,
    ) {
        super(`${method} ${url} failed with status ${status}`);
        this.name = "HttpError";
    }

    /** Status of an HttpError, or null for any other error. */
    public static statusOf(error: unknown): number | null {
        return error instanceof HttpError ? error.status : null;
    }

    /** The `message` of an HttpError's JSON body (Twitch's own explanation), or null. */
    public static messageOf(error: unknown): string | null {
        const body: unknown = error instanceof HttpError ? error.body : null;
        const message: unknown = typeof body === "object" && body !== null ? (body as Record<string, unknown>).message : null;
        return typeof message === "string" && message.length > 0 ? message : null;
    }
}

type Headers = Record<string, string>;

/** A 2xx response: the parsed body and the response headers (names in lower case). */
export interface HttpResponse<T> {
    body: T;
    headers: Headers;
}

/** What `exchange()` sends: query parameters (GET, DELETE) or a JSON body (POST, PATCH, PUT), and headers. */
export interface HttpExchangeRequest {
    params?: object;
    data?: object;
    headers?: Headers;
}

const requestTimeoutMs: number = 10000;

/** Appends params as query string; arrays become repeated parameters (?id=1&id=2). */
function buildUrl(endpoint: string, params?: object): string {
    if (!params) return endpoint;

    const url: URL = new URL(endpoint);
    for (const [key, value] of Object.entries(params as Record<string, unknown>)) {
        const values: unknown[] = Array.isArray(value) ? value : [value];
        for (const item of values) {
            if (item !== undefined && item !== null) url.searchParams.append(key, String(item));
        }
    }
    return url.toString();
}

/** fetch wrapper for JSON APIs with a timeout and optional zod validation of the response. */
@Bean()
export class HttpClient {
    /** POST with a JSON body. */
    public async post<T>(url: string, data: object, headers?: Headers, schema?: ZodType<T>): Promise<T> {
        return (await this.request("POST", url, data, headers, schema)).body;
    }

    /** Any method with the response headers – for APIs that report limits in them (Twitch's Ratelimit-*). */
    public async exchange<T>(
        method: HttpMethod,
        url: string,
        request: HttpExchangeRequest = {},
    ): Promise<HttpResponse<T>> {
        return await this.request<T>(method, buildUrl(url, request.params), request.data, request.headers);
    }

    /** Sends the request; a non-2xx status throws HttpError. */
    private async request<T>(
        method: HttpMethod,
        url: string,
        data?: object,
        headers?: Headers,
        schema?: ZodType<T>,
    ): Promise<HttpResponse<T>> {
        const requestHeaders: Headers = {
            "Content-Type": "application/json",
            ...headers,
        };
        const response: Response = await fetch(url, {
            method,
            headers: requestHeaders,
            body: data === undefined ? undefined : JSON.stringify(data),
            signal: AbortSignal.timeout(requestTimeoutMs),
        });

        // The body is read first, so an HttpError carries the error response of the API.
        const body: unknown = this.parseBody(await response.text());
        const responseHeaders: Headers = Object.fromEntries(response.headers.entries());
        if (!response.ok) {
            throw new HttpError(response.status, method, url, body, {
                requestHeaders,
                requestBody: data,
                responseHeaders,
            });
        }

        return {
            body: schema ? schema.parse(body) : body as T,
            headers: responseHeaders,
        };
    }

    /** JSON if possible, otherwise the raw text. */
    private parseBody(text: string): unknown {
        if (text.length === 0) return undefined;

        try {
            return JSON.parse(text);
        } catch {
            return text;
        }
    }
}
