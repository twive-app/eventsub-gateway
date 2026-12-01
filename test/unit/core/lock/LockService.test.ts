import {afterEach, beforeEach, describe, expect, setSystemTime, test} from "bun:test";
import {LockService} from "@core/lock/LockService.ts";
import {provideBean} from "../../../helpers.ts";
import {LockStoreMockup} from "../../../mockups/LockStoreMockup.ts";
import {LoggerMockup} from "../../../mockups/LoggerMockup.ts";

const job: string[] = ["jobs", "test"];

/** A promise that the test resolves by hand. */
interface Gate {
    promise: Promise<void>;
    open: () => void;
}

function gate(): Gate {
    let open: () => void = (): void => undefined;
    const promise: Promise<void> = new Promise<void>((resolve: () => void): void => {
        open = resolve;
    });
    return {
        promise,
        open,
    };
}

describe("LockService", (): void => {
    let store: LockStoreMockup;
    let logger: LoggerMockup;
    let locks: LockService;

    beforeEach((): void => {
        store = new LockStoreMockup();
        logger = new LoggerMockup();
        provideBean("lockStore", store);
        provideBean("logger", logger);
        provideBean("instanceManager", {instanceId: "instance-1"});
        locks = new LockService();
    });

    afterEach((): void => {
        setSystemTime();
    });

    test("tryRun runs the task under the lock and frees it afterwards", async (): Promise<void> => {
        let heldDuringTask: boolean = false;
        const ran: boolean = await locks.tryRun(job, async (): Promise<void> => {
            heldDuringTask = store.isHeld(job);
        });

        expect(ran).toBe(true);
        expect(heldDuringTask).toBe(true);
        expect(store.isHeld(job)).toBe(false);
    });

    test("tryRun skips the task while another instance holds the lock", async (): Promise<void> => {
        await store.acquire(job, "other-instance:token", 30000);
        let runs: number = 0;

        const ran: boolean = await locks.tryRun(job, async (): Promise<void> => {
            runs++;
        });

        expect(ran).toBe(false);
        expect(runs).toBe(0);
    });

    test("holdMs keeps the lock after a short job – a second instance a moment later skips it", async (): Promise<void> => {
        await locks.tryRun(job, async (): Promise<void> => undefined, 60000);
        expect(store.isHeld(job)).toBe(true);

        setSystemTime(new Date(Date.now() + 60001));
        expect(store.isHeld(job)).toBe(false);
    });

    test("run waits until the lock is free – the tasks run one after another", async (): Promise<void> => {
        const order: string[] = [];
        const first: Gate = gate();

        const running: Promise<void> = locks.run(job, async (): Promise<void> => {
            order.push("first started");
            await first.promise;
            order.push("first done");
        });
        const waiting: Promise<string> = locks.run(job, async (): Promise<string> => {
            order.push("second");
            return "result";
        });

        await Bun.sleep(60);
        expect(order).toEqual(["first started"]);

        first.open();
        await running;
        expect(await waiting).toBe("result");
        expect(order).toEqual(["first started", "first done", "second"]);
    });

    test("a failing task frees the lock and its error reaches the caller", async (): Promise<void> => {
        const failing: Promise<void> = locks.run(job, async (): Promise<void> => {
            throw new Error("boom");
        });

        expect(failing).rejects.toThrow("boom");
        await failing.catch((): void => undefined);
        expect(store.isHeld(job)).toBe(false);
    });

    test("the cron extends the locks of running tasks and warns when one was lost", async (): Promise<void> => {
        const task: Gate = gate();
        const running: Promise<void> = locks.run(job, async (): Promise<void> => await task.promise);
        await Bun.sleep(0);

        // 25 s later the lock would expire in 5 s – the cron gives it another 30 s.
        setSystemTime(new Date(Date.now() + 25000));
        await locks.extendHeldLocks();
        setSystemTime(new Date(Date.now() + 25000));
        expect(store.isHeld(job)).toBe(true);

        // Expired without being extended (e.g. Redis was down): someone else may hold it now.
        setSystemTime(new Date(Date.now() + 30001));
        await locks.extendHeldLocks();
        expect(logger.messages("warn")).toEqual(["Lock lost while its task still runs"]);

        task.open();
        await running;
    });

    test("tokens carry the instance id, so a lock in Redis shows who holds it", async (): Promise<void> => {
        await locks.tryRun(job, async (): Promise<void> => {
            expect(store.locks.get("jobs:test")?.token.startsWith("instance-1:")).toBe(true);
        });
    });
});
