import {Autowired, Bean, Cron} from "@core/bean/BeanDecorators.ts";
import type {ConfigManager, ConfigValues} from "@core/config/ConfigManager.ts";
import type {InstanceManager} from "@core/instance/InstanceManager.ts";
import type {LockService} from "@core/lock/LockService.ts";
import type {Logger} from "@core/logging/Logger.ts";
import type {ProxyService} from "@core/proxy/ProxyService.ts";
import {GatewayCloseCode} from "@gateway/GatewayProtocol.ts";
import type {ConnectionLimitStore} from "@gateway/connection/ConnectionLimitStore.ts";
import type {SocketData} from "@gateway/connection/ConnectionRegistry.ts";
import type {AppAuthFailureLimiter} from "@twitch/app/AppAuthFailureLimiter.ts";

const authFailureReason: string = "Too many failed authentication attempts, try again later";
const perAddressReason: string = "Too many connections from your address";
// The lock of a cleanup run stays a few seconds – instances whose clocks differ a little don't run it twice.
const cleanupLockHoldMs: number = 5000;

/**
 * Connection limits: the total per instance (GATEWAY_MAX_CONNECTIONS protects the process) and per address (IPv6 per
 * prefix) – in memory at the upgrade, then across every instance in Redis when the socket opens. A blocked address gets
 * no connection either.
 */
@Bean()
export class ConnectionLimitManager {
    @Autowired()
    private configManager!: ConfigManager;

    @Autowired()
    private proxyService!: ProxyService;

    @Autowired()
    private appAuthFailureLimiter!: AppAuthFailureLimiter;

    @Autowired()
    private connectionLimitStore!: ConnectionLimitStore;

    @Autowired()
    private instanceManager!: InstanceManager;

    @Autowired()
    private lockService!: LockService;

    @Autowired()
    private logger!: Logger;

    private total: number = 0;
    private readonly connectionsByAddress: Map<string, number> = new Map<string, number>();

    /** Reserves a connection slot for an address; returns a close reason if a limit is reached. */
    public acquire(address: string): SocketData["rejection"] {
        const {maxConnections, maxConnectionsPerIp}: ConfigValues["gateway"] = this.configManager.get().gateway;
        const key: string = this.toKey(address);

        const blocked: SocketData["rejection"] = this.getAuthRejection(address);
        if (blocked) return blocked;
        if (maxConnections > 0 && this.total >= maxConnections) {
            return {
                code: GatewayCloseCode.RateLimited,
                reason: "Too many connections, try again later",
            };
        }

        const count: number = this.connectionsByAddress.get(key) ?? 0;
        if (maxConnectionsPerIp > 0 && count >= maxConnectionsPerIp) {
            return {
                code: GatewayCloseCode.RateLimited,
                reason: perAddressReason,
            };
        }

        this.total++;
        this.connectionsByAddress.set(key, count + 1);
        return null;
    }

    /** Frees the slot of a closed connection. */
    public release(address: string): void {
        const key: string = this.toKey(address);
        const count: number = this.connectionsByAddress.get(key) ?? 0;
        if (count === 0) return;

        this.total--;
        if (count === 1) this.connectionsByAddress.delete(key);
        else this.connectionsByAddress.set(key, count - 1);
    }

    /**
     * The per-address limit across every instance, when the socket opens (one Redis round trip). Marks the socket so
     * its close gives the slot back. Without Redis only the count of this instance applies.
     */
    public async acquireAcrossInstances(data: SocketData): Promise<SocketData["rejection"]> {
        const limit: number = this.configManager.get().gateway.maxConnectionsPerIp;
        if (limit === 0) return null;

        try {
            const acquired: boolean = await this.connectionLimitStore.acquire(
                this.instanceManager.instanceId,
                this.toKey(data.remoteAddress),
                limit,
            );
            if (!acquired) return {
                code: GatewayCloseCode.RateLimited,
                reason: perAddressReason,
            };
        } catch (error) {
            this.logger.warnThrottled("CONNECTION", "Could not count the connection across instances, only this instance's limit applies", undefined, error);
            return null;
        }

        data.sharedSlot = true;
        return null;
    }

    /** Gives the slot across instances back (a socket that has one) – a failure is undone with this instance later. */
    public releaseAcrossInstances(data: SocketData): void {
        if (!data.sharedSlot) return;
        data.sharedSlot = false;

        this.connectionLimitStore.release(this.instanceManager.instanceId, this.toKey(data.remoteAddress))
            .catch((error: unknown): void => {
                this.logger.warnThrottled("CONNECTION", "Could not give a connection slot back across instances", {
                    id: data.connectionId,
                }, error);
            });
    }

    /**
     * Every 15 s, on one instance: the connections of an instance that crashed or stopped no longer count against
     * their addresses.
     */
    @Cron("*/15 * * * * *")
    public async releaseGoneInstances(): Promise<void> {
        try {
            await this.lockService.tryRun(["jobs", "connection-limits"], async (): Promise<void> => {
                const gone: string[] = await this.instanceManager.goneInstances();
                for (const instanceId of gone) {
                    const addresses: number = await this.connectionLimitStore.releaseInstance(instanceId);
                    if (addresses > 0) this.logger.info("CONNECTION", "Connections of a gone instance no longer count", {
                        instance: instanceId,
                        count: addresses,
                    });
                }
                if (gone.length > 0) await this.instanceManager.forgetGone(gone);
            }, cleanupLockHoldMs);
        } catch (error) {
            this.logger.warnThrottled("CONNECTION", "Could not release the connections of gone instances", undefined, error);
        }
    }

    /** Close reason if the address is blocked for too many failed authentications, otherwise null. */
    public getAuthRejection(address: string): SocketData["rejection"] {
        return this.appAuthFailureLimiter.isBlocked(address) ? {
            code: GatewayCloseCode.RateLimited,
            reason: authFailureReason,
        } : null;
    }

    /** Key of an address for the limits (IPv6 cut to its prefix). */
    private toKey(address: string): string {
        return this.proxyService.toLimitKey(address, this.configManager.get().gateway.ipv6PrefixLength);
    }
}
