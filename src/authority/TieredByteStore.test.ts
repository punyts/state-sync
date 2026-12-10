import { describe, expect, it } from "vitest";
import { createMemoryByteStore, readAll } from "./ByteTier.js";
import { TieredByteStore } from "./TieredByteStore.js";

const DAY = 24 * 60 * 60 * 1000;
const OWNER = "owner-1";

describe("TieredByteStore", () => {
    it("should move bytes unread for the idle time to cold, keep bytes read since warm, and bring cold bytes back on a read", async () => {
        // Arrange
        let now = 0;
        const clock = (): number => now;
        const warm = createMemoryByteStore(clock);
        const cold = createMemoryByteStore(clock);
        const store = new TieredByteStore(warm, cold, clock);
        const idle = await store.put(OWNER, new TextEncoder().encode("idle bytes"), 1024);
        const read = await store.put(OWNER, new TextEncoder().encode("read bytes"), 1024);
        if (idle.kind !== "stored" || read.kind !== "stored") throw new Error("not stored");
        now = 50 * DAY;
        await readAll((await store.open(OWNER, read.hash)) as AsyncIterable<Uint8Array>);
        now = 100 * DAY;

        // Act
        const moved = await store.settle(OWNER, 90 * DAY);
        const warmAfter = (await warm.list(OWNER)).map((stored) => stored.hash);
        const coldAfter = (await cold.list(OWNER)).map((stored) => stored.hash);
        const listed = (await store.list(OWNER)).map((stored) => stored.hash).sort();
        const back = new TextDecoder().decode(await readAll((await store.open(OWNER, idle.hash, { start: 0, end: 3 })) as AsyncIterable<Uint8Array>));

        // Assert
        expect(moved).toBe(1);
        expect([warmAfter, coldAfter]).toEqual([[read.hash], [idle.hash]]);
        expect(listed).toEqual([idle.hash, read.hash].sort());
        expect(back).toBe("idle");
        expect([(await warm.stat(OWNER, idle.hash))?.size, await cold.stat(OWNER, idle.hash)]).toEqual([10, undefined]);
    });

    it("should remove bytes from either tier", async () => {
        // Arrange
        let now = 0;
        const clock = (): number => now;
        const cold = createMemoryByteStore(clock);
        const store = new TieredByteStore(createMemoryByteStore(clock), cold, clock);
        const put = await store.put(OWNER, new TextEncoder().encode("gone"), 1024);
        if (put.kind !== "stored") throw new Error("not stored");
        now = 100 * DAY;
        await store.settle(OWNER, 90 * DAY);

        // Act
        const removed = await store.remove(OWNER, put.hash);

        // Assert
        expect([removed, await store.stat(OWNER, put.hash), await cold.list(OWNER)]).toEqual([true, undefined, []]);
    });
});
