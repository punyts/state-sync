import { describe, expect, it } from "vitest";
import { FencedError } from "./Ownership.js";
import { memoryObjectStore } from "./ObjectStore.js";
import { namespaceKey, ObjectEpochStorage, type RecordedSave } from "./ObjectEpochStorage.js";
import type { StoredNamespace } from "./NamespaceStorage.js";

const FOLDER = "ws1";
const ADDRESS = "1000000001/apps/notes";

const stored = (revision: number, title: string): StoredNamespace => ({
    state: { title },
    revision,
    log: Array.from({ length: revision }, (_, index) => ({ id: `c${index + 1}`, path: "title", op: "set" as const, value: title, base: index, revision: index + 1 })),
    applied: []
});

describe("ObjectEpochStorage", () => {
    it("should keep a namespace as one object with its changes written once beside it, and tell the index", async () => {
        // Arrange
        const objects = memoryObjectStore();
        const recorded: RecordedSave[] = [];
        const storage = new ObjectEpochStorage(objects, { folderOf: () => FOLDER, recorded: (save) => void recorded.push(save) });

        // Act
        await storage.save(ADDRESS, stored(1, "a"), 1);
        await storage.save(ADDRESS, stored(3, "c"), 1);
        const loaded = await new ObjectEpochStorage(objects, { folderOf: () => FOLDER }).load(ADDRESS);

        // Assert
        expect(loaded?.state).toEqual({ title: "c" });
        expect([...objects.objects.keys()].sort()).toEqual([
            `${FOLDER}/state/${ADDRESS}/log/000000000001-000000000001-000000000001.json`,
            `${FOLDER}/state/${ADDRESS}/log/000000000001-000000000002-000000000003.json`,
            namespaceKey(FOLDER, ADDRESS)
        ]);
        expect(recorded.map((save) => [save.revision, save.before, save.changes.length])).toEqual([
            [1, undefined, 1],
            [3, { title: "a" }, 2]
        ]);
        expect(await storage.addresses("1000000001/")).toEqual([ADDRESS]);
    });

    it("should refuse a save from an older epoch, also from a storage that has not read the namespace, and write nothing for a resave", async () => {
        // Arrange
        const objects = memoryObjectStore();
        const newer = new ObjectEpochStorage(objects, { folderOf: () => FOLDER });
        const older = new ObjectEpochStorage(objects, { folderOf: () => FOLDER });
        await older.save(ADDRESS, stored(1, "a"), 1);
        await newer.save(ADDRESS, stored(2, "b"), 2);

        // Act
        const refused = older.save(ADDRESS, stored(3, "stale"), 1);
        await newer.save(ADDRESS, stored(2, "b"), 2);

        // Assert
        await expect(refused).rejects.toBeInstanceOf(FencedError);
        expect((await newer.load(ADDRESS))?.state).toEqual({ title: "b" });
    });

    it("should roll an unfinished batch forward before loading a namespace of its owner", async () => {
        // Arrange
        const objects = memoryObjectStore();
        const other = "1000000001/apps/tasks";
        await objects.put(`${FOLDER}/batch/1000000001/1-x.json`, new TextEncoder().encode(JSON.stringify({ saves: [{ address: ADDRESS, stored: stored(1, "a"), epoch: 1 }, { address: other, stored: stored(1, "t"), epoch: 1 }] })));
        const storage = new ObjectEpochStorage(objects, { folderOf: () => FOLDER });

        // Act
        const loaded = await storage.load(other);

        // Assert
        expect(loaded?.state).toEqual({ title: "t" });
        expect((await storage.load(ADDRESS))?.state).toEqual({ title: "a" });
        expect([...objects.objects.keys()].some((key) => key.includes("/batch/"))).toBe(false);
    });

    it("should remove a namespace and refuse a removal from an older epoch", async () => {
        // Arrange
        const objects = memoryObjectStore();
        const storage = new ObjectEpochStorage(objects, { folderOf: () => FOLDER });
        await storage.save(ADDRESS, stored(1, "a"), 2);

        // Act
        const refused = storage.remove(ADDRESS, 1);
        await refused.catch(() => undefined);
        await storage.remove(ADDRESS, 2);

        // Assert
        await expect(refused).rejects.toBeInstanceOf(FencedError);
        expect(await storage.load(ADDRESS)).toBeUndefined();
    });
});
