import { report } from "@punyts/core";
import { isResave, type StoredNamespace } from "./NamespaceStorage.js";
import { FencedError, type BatchSave, type EpochStorage } from "./Ownership.js";
import type { JournalEntry } from "./RecordJournal.js";

const CATEGORY = "state-sync.record";

/** The record a write-behind storage writes to: epoch storage that can remove, list and give a namespace's epoch */
export type RecordStorage = EpochStorage & {
    remove?(address: string, epoch?: number): Promise<void>;
    addresses?(prefix: string): Promise<string[]>;
    epochOf?(address: string): Promise<number>;
};

/** What a write-behind storage keeps of one namespace until it is in the record */
interface Held {
    stored: StoredNamespace;
    epoch: number;
}

export interface WriteBehindOptions {
    /** How long a save waits in memory at most before it is written to the record; 1 second by default */
    readonly flushMs?: number;
    /** How long it waits before writing a namespace again after the record refused it; 1 second by default */
    readonly retryMs?: number;
    /** Told which namespaces a flush is about to write, before it writes them (`RecordJournal.write`) */
    readonly journal?: (entries: readonly JournalEntry[]) => Promise<void>;
    /**
     * The namespaces written to the record before a save is answered, as without this storage: those read by others
     * at once after a change, such as the edge's records and their lookups
     */
    readonly writeThrough?: (address: string) => boolean;
}

/**
 * A save is taken once two nodes hold it (docs/design/statenet-persistence.md, "Decisions"): the node that sends it
 * keeps its namespace, and this storage keeps the save in memory and answers at once, then writes the newest save of
 * each namespace to the record within `flushMs`. A load sees what is held first. A save under an older epoch than one
 * held is refused here; one the record refuses as fenced is dropped and reported, since a newer holder has it. A record
 * that fails keeps the save held and tries again. `flush` writes everything held (on stop)
 */
export class WriteBehindStorage implements EpochStorage {
    private readonly held = new Map<string, Held>();
    private readonly flushMs: number;
    private readonly retryMs: number;
    private readonly journal: ((entries: readonly JournalEntry[]) => Promise<void>) | undefined;
    private readonly writeThrough: (address: string) => boolean;
    private timer: ReturnType<typeof setTimeout> | undefined;
    /** The write to the record under way, which the next waits out */
    private flushing: Promise<void> | undefined;

    constructor(
        private readonly record: RecordStorage,
        options: WriteBehindOptions = {}
    ) {
        this.flushMs = options.flushMs ?? 1000;
        this.retryMs = options.retryMs ?? 1000;
        this.journal = options.journal;
        this.writeThrough = options.writeThrough ?? (() => false);
    }

    /** How many namespaces wait to be written */
    get pending(): number {
        return this.held.size;
    }

    /** Whether a save of the namespace waits to be written: a node that sent one keeps it until this is false */
    holds(address: string): boolean {
        return this.held.has(address);
    }

    async load(address: string): Promise<StoredNamespace | undefined> {
        return this.held.get(address)?.stored ?? this.record.load(address);
    }

    async save(address: string, stored: StoredNamespace, epoch: number): Promise<void> {
        this.hold(address, stored, epoch);
        if (!this.writeThrough(address)) {
            this.schedule(this.flushMs);
            return;
        }
        // a save the record could not take now stays held and is tried again, but is not answered as saved
        const refused = (await this.drain([address])).get(address);
        if (refused !== undefined) throw refused;
    }

    async saveBatch(saves: readonly BatchSave[]): Promise<void> {
        for (const save of saves) {
            const found = this.held.get(save.address);
            if (found !== undefined && save.epoch < found.epoch) throw new FencedError(save.address, save.epoch, found.epoch);
        }
        // a batch lands whole: written to the record together, now, so no part of it waits behind another
        await this.drain(saves.map((save) => save.address));
        await this.journal?.(saves.map((save) => ({ address: save.address, revision: save.stored.revision })));
        if (this.record.saveBatch !== undefined) await this.record.saveBatch(saves);
        else for (const save of saves) await this.record.save(save.address, save.stored, save.epoch);
    }

    async remove(address: string, epoch?: number): Promise<void> {
        // after any write under way, so a save of the namespace in flight cannot put it back
        await this.exclusive(async () => {
            const found = this.held.get(address);
            if (found !== undefined && epoch !== undefined && epoch < found.epoch) throw new FencedError(address, epoch, found.epoch);
            this.held.delete(address);
            await this.record.remove?.(address, epoch);
        });
    }

    /** The addresses saved under a prefix, held or in the record, in order */
    async addresses(prefix: string): Promise<string[]> {
        const recorded = (await this.record.addresses?.(prefix)) ?? [];
        const held = [...this.held.keys()].filter((address) => address.startsWith(prefix));
        return [...new Set([...recorded, ...held])].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    }

    /** The epoch a namespace was last saved under, held or in the record; 0 when there is none */
    async epochOf(address: string): Promise<number> {
        return this.held.get(address)?.epoch ?? (await this.record.epochOf?.(address)) ?? 0;
    }

    /**
     * Writes everything held to the record (on stop), trying again while the record fails, up to `deadlineMs`; throws
     * when saves are still held then, so a stop that would lose them is not quiet
     */
    async flush(deadlineMs = 30_000): Promise<void> {
        const until = Date.now() + deadlineMs;
        for (;;) {
            if (this.timer !== undefined) clearTimeout(this.timer);
            this.timer = undefined;
            await this.drain([...this.held.keys()]);
            if (this.held.size === 0) return;
            if (Date.now() >= until) break;
            await new Promise((resolve) => setTimeout(resolve, Math.min(this.retryMs, Math.max(0, until - Date.now()))));
        }
        if (this.timer !== undefined) clearTimeout(this.timer);
        this.timer = undefined;
        throw new Error(`The record did not take ${this.held.size} held saves`);
    }

    private hold(address: string, stored: StoredNamespace, epoch: number): void {
        const found = this.held.get(address);
        if (found !== undefined) {
            if (epoch < found.epoch) throw new FencedError(address, epoch, found.epoch);
            if (epoch === found.epoch && isResave(stored, found.stored)) return;
        }
        this.held.set(address, { stored, epoch });
    }

    private schedule(ms: number): void {
        if (this.timer !== undefined) return;
        this.timer = setTimeout(() => {
            this.timer = undefined;
            void this.drain([...this.held.keys()]);
        }, ms);
        this.timer.unref?.();
    }

    /** Runs one write to the record at a time: a drain or a removal */
    private async exclusive<T>(work: () => Promise<T>): Promise<T> {
        while (this.flushing !== undefined) await this.flushing.catch(() => undefined);
        const run = work();
        const done = run.then(() => undefined);
        this.flushing = done;
        try {
            return await run;
        } finally {
            if (this.flushing === done) this.flushing = undefined;
        }
    }

    /** Writes the namespaces named, one flush at a time */
    private drain(addresses: readonly string[]): Promise<Map<string, Error>> {
        return this.exclusive(() => this.drainNow(addresses));
    }

    private async drainNow(addresses: readonly string[]): Promise<Map<string, Error>> {
        const refused = new Map<string, Error>();
        await (async () => {
            let failed = false;
            const writing = addresses.flatMap((address) => {
                const found = this.held.get(address);
                return found === undefined ? [] : [{ address, revision: found.stored.revision }];
            });
            try {
                await this.journal?.(writing);
            } catch (error) {
                report(CATEGORY, "Could not write the journal: %s", [(error as Error).message]);
                for (const each of writing) refused.set(each.address, error as Error);
                this.schedule(this.retryMs);
                return;
            }
            for (const address of addresses) {
                const found = this.held.get(address);
                if (found === undefined) continue;
                try {
                    await this.record.save(address, found.stored, found.epoch);
                    // a newer save that came while this one was written stays held
                    if (this.held.get(address) === found) this.held.delete(address);
                } catch (error) {
                    refused.set(address, error as Error);
                    if (error instanceof FencedError) {
                        if (this.held.get(address) === found) this.held.delete(address);
                        report(CATEGORY, "The record refused %s at epoch %s: epoch %s holds it", [address, found.epoch, error.current]);
                    } else {
                        failed = true;
                        report(CATEGORY, "Could not write %s to the record: %s", [address, (error as Error).message]);
                    }
                }
            }
            if (failed) this.schedule(this.retryMs);
        })();
        return refused;
    }
}
