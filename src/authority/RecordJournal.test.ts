import { describe, expect, it } from "vitest";
import { memoryObjectStore } from "./ObjectStore.js";
import { RecordJournal } from "./RecordJournal.js";

describe("RecordJournal", () => {
    it("should give the pages after a key in the order they were written, and trim those taken", async () => {
        // Arrange
        const objects = memoryObjectStore();
        let now = 1_000;
        const journal = new RecordJournal(objects, "aggregate-1", () => now);
        await journal.write([{ address: "1/apps/a", revision: 1 }]);
        now = 2_000;
        await journal.write([{ address: "1/apps/b", revision: 4 }]);
        await journal.write([]);

        // Act
        const all = await journal.after(undefined);
        const later = await journal.after(all[0]?.key);
        await journal.trim(all[0]?.key as string);

        // Assert
        expect(all.map((page) => page.entries)).toEqual([[{ address: "1/apps/a", revision: 1 }], [{ address: "1/apps/b", revision: 4 }]]);
        expect(later.map((page) => page.key)).toEqual([all[1]?.key]);
        expect((await journal.after(undefined)).length).toBe(1);
    });
});
