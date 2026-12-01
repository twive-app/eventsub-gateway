import {Autowired, Bean, Cron} from "@core/bean/BeanDecorators.ts";
import type {ConfigManager, ConfigValues} from "@core/config/ConfigManager.ts";
import type {Logger} from "@core/logging/Logger.ts";
import type {ProxyService} from "@core/proxy/ProxyService.ts";
import type {AppAuthFailureStore, AuthFailureCount} from "@twitch/app/AppAuthFailureStore.ts";

/** Failed authentications of one address within the current window. */
interface AuthFailureWindow {
    count: number;
    endsAt: number;
}

/**
 * Blocks an address after too many wrong client ids or secrets (GATEWAY_AUTH_FAILURE_*) – for IDENTIFY, RESUME and
 * /twitch/subscriptions alike, so no way in can be used to guess secrets. Counted in Redis across every instance; this
 * process keeps what it last saw, for the check at the WebSocket upgrade and while Redis is down. IPv6 per prefix.
 */
@Bean()
export class AppAuthFailureLimiter {
    @Autowired()
    private configManager!: ConfigManager;

    @Autowired()
    private proxyService!: ProxyService;

    @Autowired()
    private appAuthFailureStore!: AppAuthFailureStore;

    @Autowired()
    private logger!: Logger;

    // Address key → the failures this process last saw (from Redis, or counted itself while Redis is down).
    private readonly failures: Map<string, AuthFailureWindow> = new Map<string, AuthFailureWindow>();

    /** Whether the address reached the limit – from what this process last saw, without Redis (WebSocket upgrade). */
    public isBlocked(address: string): boolean {
        const limit: number = this.configManager.get().gateway.authFailure.limit;
        const failures: AuthFailureWindow | undefined = this.failures.get(this.toKey(address));
        return limit > 0 && failures !== undefined && failures.count >= limit && failures.endsAt > Date.now();
    }

    /**
     * Whether the address reached the limit on any instance – read from Redis before an authentication; without Redis
     * what this process last saw.
     */
    public async checkBlocked(address: string): Promise<boolean> {
        if (this.configManager.get().gateway.authFailure.limit === 0) return false;

        const key: string = this.toKey(address);
        try {
            const current: AuthFailureCount | null = await this.appAuthFailureStore.get(key);
            if (current) this.remember(key, current);
            else this.failures.delete(key);
        } catch (error) {
            this.logger.warnThrottled("AUTH", "Could not read the failed authentications, using this instance's", {
                ip: key,
            }, error);
        }
        return this.isBlocked(address);
    }

    /**
     * Counts a rejected client id or secret on every instance; reaching the limit blocks the address until the window
     * ends. Without Redis it is counted by this process alone. Never rejects.
     */
    public async recordFailure(address: string): Promise<void> {
        const {limit, windowMs}: ConfigValues["gateway"]["authFailure"] = this.configManager.get().gateway.authFailure;
        if (limit === 0) return;

        const key: string = this.toKey(address);
        let failures: AuthFailureWindow;
        try {
            failures = this.remember(key, await this.appAuthFailureStore.record(key, windowMs));
        } catch (error) {
            this.logger.warnThrottled("AUTH", "Could not count a failed authentication across instances", {
                ip: key,
            }, error);
            failures = this.countLocally(key, windowMs);
        }

        // Logged once – by the instance whose failure reached the limit.
        if (failures.count === limit) {
            const seconds: number = Math.ceil((failures.endsAt - Date.now()) / 1000);
            this.logger.warn("AUTH", "Too many failed authentications, address blocked", {
                ip: key,
                failures: limit,
                time: `${seconds}s`,
            });
        }
    }

    /** Forgets finished windows every minute so the map doesn't grow. */
    // Every instance, no lock: it cleans up what this process remembers.
    @Cron("0 * * * * *")
    public removeExpired(): void {
        const now: number = Date.now();
        for (const [key, failures] of this.failures) {
            if (failures.endsAt <= now) this.failures.delete(key);
        }
    }

    /** Keeps what Redis said about an address. */
    private remember(key: string, current: AuthFailureCount): AuthFailureWindow {
        const failures: AuthFailureWindow = {
            count: current.count,
            endsAt: Date.now() + current.remainingMs,
        };
        this.failures.set(key, failures);
        return failures;
    }

    /** Counts a failure in this process only (Redis down). */
    private countLocally(key: string, windowMs: number): AuthFailureWindow {
        const now: number = Date.now();
        const current: AuthFailureWindow | undefined = this.failures.get(key);
        const failures: AuthFailureWindow = current && current.endsAt > now ? current : {
            count: 0,
            endsAt: now + windowMs,
        };
        failures.count++;
        this.failures.set(key, failures);
        return failures;
    }

    /** Key of an address (IPv6 cut to its prefix, like the connection limits). */
    private toKey(address: string): string {
        return this.proxyService.toLimitKey(address, this.configManager.get().gateway.ipv6PrefixLength);
    }
}
