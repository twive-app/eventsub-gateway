import crypto from "node:crypto";
import {Autowired, Bean, Cron, OnRedisReady, ShutdownHook} from "@core/bean/BeanDecorators.ts";
import type {InstanceStore} from "@core/instance/InstanceStore.ts";
import type {Logger} from "@core/logging/Logger.ts";

// The sign of life is renewed every 5 s (the @Cron below) – an instance that stops renewing counts as gone after 15 s.
const aliveTtlMs: number = 15000;

/**
 * The identity of this process among the instances sharing one Redis database: a random id and a sign of life in
 * Redis that the others can check.
 */
@Bean()
export class InstanceManager {
    @Autowired()
    private instanceStore!: InstanceStore;

    @Autowired()
    private logger!: Logger;

    public readonly instanceId: string = crypto.randomUUID();
    private readonly startedAt: number = Date.now();

    /** Announces this instance once Redis is reachable – before anything checks which instances are alive. */
    @OnRedisReady()
    public async register(): Promise<void> {
        await this.markAlive();
        this.logger.success("CLUSTER", "Instance registered", {
            id: this.instanceId,
        });
    }

    /** Renews the sign of life; while Redis is down it is skipped – the key comes back with the connection. */
    @Cron("*/5 * * * * *")
    public async renew(): Promise<void> {
        try {
            await this.markAlive();
        } catch (error) {
            this.logger.warnThrottled("CLUSTER", "Could not renew the sign of life of this instance", {
                id: this.instanceId,
            }, error);
        }
    }

    /** Shutdown: the others may take over at once instead of waiting for the TTL – after the gateway, before Redis. */
    @ShutdownHook(90)
    public async unregister(): Promise<void> {
        try {
            await this.instanceStore.remove(this.instanceId);
        } catch (error) {
            this.logger.warn("CLUSTER", "Could not remove the sign of life, it expires on its own", {
                id: this.instanceId,
            }, error);
        }
    }

    /** The instances among `instanceIds` that are still running – this one always is. */
    public async aliveInstances(instanceIds: string[]): Promise<Set<string>> {
        const others: string[] = [...new Set<string>(instanceIds)].filter((instanceId: string): boolean =>
            instanceId !== this.instanceId,
        );
        const alive: Set<string> = await this.instanceStore.getAlive(others);
        alive.add(this.instanceId);
        return alive;
    }

    /** Writes the sign of life with its TTL. */
    private async markAlive(): Promise<void> {
        await this.instanceStore.markAlive({
            instanceId: this.instanceId,
            startedAt: this.startedAt,
        }, aliveTtlMs);
    }
}
