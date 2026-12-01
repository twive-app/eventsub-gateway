import crypto from "node:crypto";
import {Autowired, Bean, Cron} from "@core/bean/BeanDecorators.ts";
import {MainError} from "@core/error/ErrorReporter.ts";
import type {InstanceManager} from "@core/instance/InstanceManager.ts";
import type {Logger} from "@core/logging/Logger.ts";
import type {LockStore} from "@core/lock/LockStore.ts";

// A held lock lives 30 s and is extended every 10 s (the @Cron below) – a crashed holder frees it within 30 s.
const lockTtlMs: number = 30000;
// A waiting caller tries again after 25 ms, doubling up to 500 ms, and gives up after 10 minutes.
const waitStartMs: number = 25;
const waitMaxMs: number = 500;
const maxWaitMs: number = 10 * 60 * 1000;

/** A lock held by this process. */
interface HeldLock {
    name: string[];
    token: string;
}

/**
 * Locks across every instance on the same Redis database: work that may run only once at a time in the whole cluster
 * runs inside one. `tryRun` skips when another instance holds the lock (background jobs), `run` waits until it is free
 * (work that must run one after another). Never hold a user lock while waiting for an app lock.
 */
@Bean()
export class LockService {
    @Autowired()
    private lockStore!: LockStore;

    @Autowired()
    private instanceManager!: InstanceManager;

    @Autowired()
    private logger!: Logger;

    // The locks this process holds right now – extended until their task finished.
    private readonly held: Set<HeldLock> = new Set<HeldLock>();

    /**
     * Runs the task only if no instance holds the lock – false if it was skipped. With `holdMs` the lock stays taken
     * at least that long after the start, so an instance whose clock is a little behind doesn't run a job again.
     */
    public async tryRun(name: string[], task: () => Promise<void>, holdMs: number = 0): Promise<boolean> {
        const token: string = this.newToken();
        const startedAt: number = Date.now();
        if (!await this.lockStore.acquire(name, token, Math.max(lockTtlMs, holdMs))) return false;

        await this.hold({
            name,
            token,
        }, task, startedAt + holdMs);
        return true;
    }

    /** Waits until the lock is free, then runs the task – one holder at a time across every instance. */
    public async run<T>(name: string[], task: () => Promise<T>): Promise<T> {
        const token: string = this.newToken();
        const giveUpAt: number = Date.now() + maxWaitMs;
        let delay: number = waitStartMs;

        while (!await this.lockStore.acquire(name, token, lockTtlMs)) {
            if (Date.now() >= giveUpAt) {
                throw new MainError("LOCK_TIMEOUT", `Waited ${maxWaitMs / 1000} s for the lock ${name.join(":")}`);
            }
            // Random within the delay – waiters that collided don't retry in lockstep.
            await Bun.sleep(delay / 2 + Math.random() * delay / 2);
            delay = Math.min(delay * 2, waitMaxMs);
        }

        return await this.hold({
            name,
            token,
        }, task, 0);
    }

    /** Keeps the locks of running tasks alive – a task may take longer than the TTL. */
    @Cron("*/10 * * * * *")
    public async extendHeldLocks(): Promise<void> {
        for (const lock of this.held) {
            try {
                if (await this.lockStore.extend(lock.name, lock.token, lockTtlMs)) continue;
                this.logger.warn("CLUSTER", "Lock lost while its task still runs", {
                    lock: lock.name.join(":"),
                });
            } catch (error) {
                this.logger.warnThrottled("CLUSTER", "Could not extend a lock", {
                    lock: lock.name.join(":"),
                }, error);
            }
        }
    }

    /** Runs the task while holding the lock, then frees it – kept until `keepUntil` if that is still ahead. */
    private async hold<T>(lock: HeldLock, task: () => Promise<T>, keepUntil: number): Promise<T> {
        this.held.add(lock);
        try {
            return await task();
        } finally {
            this.held.delete(lock);
            try {
                await this.lockStore.release(lock.name, lock.token, keepUntil - Date.now());
            } catch (error) {
                this.logger.warn("CLUSTER", "Could not release a lock, it expires on its own", {
                    lock: lock.name.join(":"),
                }, error);
            }
        }
    }

    /** A token no other holder has – the instance id in front tells who holds a lock. */
    private newToken(): string {
        return `${this.instanceManager.instanceId}:${crypto.randomUUID()}`;
    }
}
