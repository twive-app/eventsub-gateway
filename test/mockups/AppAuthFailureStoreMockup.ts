import type {AuthFailureCount} from "@twitch/app/AppAuthFailureStore.ts";

/** A window as the stand-in keeps it. */
interface FailureWindow {
    count: number;
    endsAt: number;
}

/**
 * AppAuthFailureStore in memory: failures per address key in windows that end. One instance shared by several limiters
 * is Redis shared by several gateway instances; `down` makes every call fail like a lost Redis.
 */
export class AppAuthFailureStoreMockup {
    public down: boolean = false;
    private readonly windows: Map<string, FailureWindow> = new Map<string, FailureWindow>();

    public async record(key: string, windowMs: number): Promise<AuthFailureCount> {
        if (this.down) throw new Error("Redis is not connected");
        const current: FailureWindow | undefined = this.current(key);
        const next: FailureWindow = {
            count: (current?.count ?? 0) + 1,
            endsAt: current?.endsAt ?? Date.now() + windowMs,
        };
        this.windows.set(key, next);
        return {
            count: next.count,
            remainingMs: next.endsAt - Date.now(),
        };
    }

    public async get(key: string): Promise<AuthFailureCount | null> {
        if (this.down) throw new Error("Redis is not connected");
        const current: FailureWindow | undefined = this.current(key);
        return current ? {
            count: current.count,
            remainingMs: current.endsAt - Date.now(),
        } : null;
    }

    /** The window of a key if it hasn't ended. */
    private current(key: string): FailureWindow | undefined {
        const window: FailureWindow | undefined = this.windows.get(key);
        return window && window.endsAt > Date.now() ? window : undefined;
    }
}
