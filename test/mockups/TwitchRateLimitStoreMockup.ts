import {
    TwitchRateLimitHelper,
    type TwitchRateLimitBucket,
    type TwitchRateLimitHeaders,
    type TwitchRateLimitTake,
} from "@twitch/TwitchRateLimitHelper.ts";

/**
 * TwitchRateLimitStore in memory: one bucket per client id with the math of TwitchRateLimitHelper (the Lua scripts do
 * the same on Redis). One instance shared by several limiters is Redis shared by several gateway instances; `down`
 * makes every call fail like a lost Redis.
 */
export class TwitchRateLimitStoreMockup {
    public down: boolean = false;
    private readonly buckets: Map<string, TwitchRateLimitBucket> = new Map<string, TwitchRateLimitBucket>();

    public async take(clientId: string, cost: number, floor: number, share: number): Promise<number> {
        this.checkUp();
        const result: TwitchRateLimitTake = TwitchRateLimitHelper.take(
            this.buckets.get(clientId) ?? null,
            Date.now(),
            cost,
            floor,
            share,
        );
        this.buckets.set(clientId, result.bucket);
        return result.waitMs;
    }

    public async sync(clientId: string, headers: TwitchRateLimitHeaders, share: number): Promise<number> {
        this.checkUp();
        const bucket: TwitchRateLimitBucket = TwitchRateLimitHelper.sync(
            this.buckets.get(clientId) ?? null,
            Date.now(),
            headers,
            share,
        );
        this.buckets.set(clientId, bucket);
        return bucket.tokens;
    }

    public async countBelow(clientIds: string[], reserve: number, share: number): Promise<number> {
        this.checkUp();
        return clientIds.filter((clientId: string): boolean => TwitchRateLimitHelper.isBelowReserve(
            this.buckets.get(clientId) ?? null,
            Date.now(),
            reserve,
            share,
        )).length;
    }

    /** Points left in the bucket of an app right now (a missing bucket is full). */
    public tokens(clientId: string, share: number = 1): number {
        return TwitchRateLimitHelper.refill(this.buckets.get(clientId) ?? null, Date.now(), share).tokens;
    }

    /** The size of Twitch's bucket the gateway counts with for an app. */
    public limit(clientId: string): number {
        return this.buckets.get(clientId)?.limit ?? TwitchRateLimitHelper.defaultLimit;
    }

    /** Sets the points left, as if the gateway had spent the rest. */
    public setTokens(clientId: string, tokens: number): void {
        this.buckets.set(clientId, {
            tokens,
            updatedAt: Date.now(),
            limit: this.buckets.get(clientId)?.limit ?? TwitchRateLimitHelper.defaultLimit,
        });
    }

    private checkUp(): void {
        if (this.down) throw new Error("Redis is not connected");
    }
}
