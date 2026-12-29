import type { ObjectStore } from "./ObjectStore.js";

/** One namespace a flush wrote: its address and the revision it was written at */
export interface JournalEntry {
    readonly address: string;
    readonly revision: number;
}

/** A journal object: its key, which sorts by when it was written, and its entries */
export interface JournalPage {
    readonly key: string;
    readonly entries: readonly JournalEntry[];
}

const PREFIX = "statenet/journal/";
const encoder = new TextEncoder();
const decoder = new TextDecoder();

/**
 * The record's journal (docs/design/statenet-persistence.md, "The index follows the record"): before a flush writes
 * namespaces to the record, it writes which, as one object `statenet/journal/<ms>-<node>-<n>.json`; the index reads the
 * pages after the last it took when it starts, so a save written to the record and not to the index is caught up
 */
export class RecordJournal {
    private count = 0;

    constructor(
        private readonly objects: ObjectStore,
        private readonly node: string,
        private readonly now: () => number = Date.now
    ) {}

    async write(entries: readonly JournalEntry[]): Promise<void> {
        if (entries.length === 0) return;
        const key = `${PREFIX}${String(this.now()).padStart(15, "0")}-${this.node}-${++this.count}.json`;
        await this.objects.put(key, encoder.encode(JSON.stringify(entries)));
    }

    /** The pages written after the key given (all of them without one), oldest first */
    async after(key: string | undefined): Promise<JournalPage[]> {
        const keys = (await this.objects.list(PREFIX)).map((each) => each.key).filter((each) => key === undefined || each > key).sort();
        const pages: JournalPage[] = [];
        for (const each of keys) {
            const found = await this.objects.get(each);
            if (found !== undefined) pages.push({ key: each, entries: JSON.parse(decoder.decode(found.bytes)) as JournalEntry[] });
        }
        return pages;
    }

    /** Removes the pages up to and including a key, once the index took them */
    async trim(through: string): Promise<void> {
        for (const { key } of await this.objects.list(PREFIX)) if (key <= through) await this.objects.remove(key);
    }
}
