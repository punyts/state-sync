import { describe, expect, it } from "vitest";
import { memoryObjectStore } from "./ObjectStore.js";
import { ObjectEpochStorage } from "./ObjectEpochStorage.js";
import { FencedError } from "./Ownership.js";
import { WriteBehindStorage } from "./WriteBehindStorage.js";
import type { StoredNamespace } from "./NamespaceStorage.js";

const ADDRESS = "1000000001/apps/notes";
const stored = (revision: number, title: string): StoredNamespace => ({ state: { title }, revision, log: [], applied: [] });

describe("WriteBehindStorage", () => {
    it("should answer a save at once, serve it from memory, and write only the newest of each namespace to the record", async () => {
        // Arrange
        const objects = memoryObjectStore();
        const record = new ObjectEpochStorage(objects, { folderOf: () => "ws" });
        const storage = new WriteBehindStorage(record, { flushMs: 60_000 });

        // Act
        await storage.save(ADDRESS, stored(1, "a"), 1);
        await storage.save(ADDRESS, stored(2, "b"), 1);
        const beforeFlush = await record.load(ADDRESS);
        const held = await storage.load(ADDRESS);
        const holdsBefore = storage.holds(ADDRESS);
        await storage.flush();

        // Assert
        expect(beforeFlush).toBeUndefined();
        expect(held?.state).toEqual({ title: "b" });
        expect(holdsBefore).toBe(true);
        expect(storage.holds(ADDRESS)).toBe(false);
        expect((await new ObjectEpochStorage(objects, { folderOf: () => "ws" }).load(ADDRESS))?.state).toEqual({ title: "b" });
        expect(storage.pending).toBe(0);
    });

    it("should refuse a save under an older epoch than one it holds, fail a flush the record refused, and keep the save to try again", async () => {
        // Arrange
        let fail = true;
        const saved: number[] = [];
        const storage = new WriteBehindStorage(
            {
                load: async () => undefined,
                save: async (_address, value) => {
                    if (fail) throw new Error("down");
                    saved.push(value.revision);
                }
            },
            { flushMs: 60_000, retryMs: 60_000 }
        );
        await storage.save(ADDRESS, stored(1, "a"), 2);

        // Act
        const refused = storage.save(ADDRESS, stored(2, "old"), 1).catch((error: unknown) => error);
        const stopFailed = await storage.flush(0).catch((error: unknown) => error);
        const heldAfterFailure = storage.pending;
        fail = false;
        await storage.flush();

        // Assert
        expect(await refused).toBeInstanceOf(FencedError);
        expect(stopFailed).toBeInstanceOf(Error);
        expect(heldAfterFailure).toBe(1);
        expect(saved).toEqual([1]);
    });

    it("should write a namespace it writes through before answering, and refuse it when the record fences it", async () => {
        // Arrange
        const objects = memoryObjectStore();
        const record = new ObjectEpochStorage(objects, { folderOf: () => "ws" });
        const storage = new WriteBehindStorage(record, { flushMs: 60_000, writeThrough: (address) => address.endsWith("/edge") });
        await record.save("1000000001/edge", stored(1, "newer"), 5);

        // Act
        await storage.save("1000000002/edge", stored(1, "a"), 1);
        const fenced = await storage.save("1000000001/edge", stored(2, "old"), 4).catch((error: unknown) => error);

        // Assert
        expect((await record.load("1000000002/edge"))?.state).toEqual({ title: "a" });
        expect(fenced).toBeInstanceOf(FencedError);
        expect(storage.pending).toBe(0);
    });
});
