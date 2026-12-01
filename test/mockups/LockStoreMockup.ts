/** A held lock: its token and when it expires. */
interface MockLock {
    token: string;
    expiresAt: number;
}

/**
 * LockStore in memory – the same rules (NX, only the holder's token extends or frees, expiry) without Redis. Two bean
 * sets that share one instance behave like two gateway instances on one Redis.
 */
export class LockStoreMockup {
    public readonly locks: Map<string, MockLock> = new Map<string, MockLock>();
    // How often a lock was taken, by name – shows that work ran under its lock.
    public readonly acquired: Map<string, number> = new Map<string, number>();

    public async acquire(name: string[], token: string, ttlMs: number): Promise<boolean> {
        const key: string = name.join(":");
        if (this.current(key)) return false;

        this.locks.set(key, {
            token,
            expiresAt: Date.now() + ttlMs,
        });
        this.acquired.set(key, (this.acquired.get(key) ?? 0) + 1);
        return true;
    }

    public async extend(name: string[], token: string, ttlMs: number): Promise<boolean> {
        const lock: MockLock | undefined = this.current(name.join(":"));
        if (lock?.token !== token) return false;

        lock.expiresAt = Date.now() + ttlMs;
        return true;
    }

    public async release(name: string[], token: string, keepMs: number = 0): Promise<boolean> {
        const key: string = name.join(":");
        const lock: MockLock | undefined = this.current(key);
        if (lock?.token !== token) return false;

        if (keepMs > 0) lock.expiresAt = Date.now() + keepMs;
        else this.locks.delete(key);
        return true;
    }

    /** Time passes until every lock expired – e.g. before the next run of a job that keeps its lock a while. */
    public expireAll(): void {
        this.locks.clear();
    }

    /** Whether someone holds the lock right now. */
    public isHeld(name: string[]): boolean {
        return this.current(name.join(":")) !== undefined;
    }

    /** The lock if it hasn't expired. */
    private current(key: string): MockLock | undefined {
        const lock: MockLock | undefined = this.locks.get(key);
        if (lock && lock.expiresAt <= Date.now()) {
            this.locks.delete(key);
            return undefined;
        }
        return lock;
    }
}
