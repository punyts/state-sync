import { report } from "@punyts/core";
import type { RevisedChange } from "../Change.js";
import { isResave, serialOf, type StoredNamespace } from "./NamespaceStorage.js";
import { FencedError, type BatchSave, type EpochStorage } from "./Ownership.js";
import { PreconditionFailedError, type ObjectStore } from "./ObjectStore.js";

/** The category of the record's reports: addresses, epochs and revisions, never values */
const CATEGORY = "state-sync.record";
/** How many times a save reads the namespace again when another put moved it between its read and its put */
const MOVED_TRIES = 5;
/** How many namespaces a writer keeps as it last read or wrote them, so the next save skips a read; the oldest go first */
const KNOWN_LIMIT = 1000;

/** One save as the index sees it, once it is in the record */
export interface RecordedSave {
    /** The workspace whose folder holds the namespace */
    readonly folder: string;
    readonly address: string;
    readonly epoch: number;
    /** What the record held before the save; undefined for a new namespace */
    readonly before: StoredNamespace["state"] | undefined;
    readonly after: StoredNamespace["state"];
    readonly revision: number;
    /** The save's serial (`serialOf`): above the revision when only its requests or history moved */
    readonly serial: number;
    /** The changes the save brought, oldest first, each with its actor */
    readonly changes: readonly RevisedChange[];
    readonly requests: NonNullable<StoredNamespace["requests"]>;
}

export interface ObjectEpochStorageOptions {
    /** The workspace a namespace belongs to: its folder in the store; undefined for one no workspace holds (nothing saved yet) */
    readonly folderOf: (address: string) => string | undefined | Promise<string | undefined>;
    /** The folders that hold namespaces under a prefix, for `addresses` (a prefix may span workspaces); default the prefix's own folder */
    readonly foldersOf?: (prefix: string) => readonly string[] | Promise<readonly string[]>;
    /** Called after each save is in the record, and after each removal (`after` empty, revision 0); an error is reported, never thrown */
    readonly recorded?: (save: RecordedSave) => void | Promise<void>;
    /** A reader beside the one writer: it rolls no batch forward (the writer does, and tells the index) */
    readonly readOnly?: boolean;
}

/** The most changes kept to undo for a namespace: an instance's window. A longer history saved here is trimmed to it */
export const HISTORY_WINDOW = 100;

/** What one namespace's object holds: the stored namespace and the epoch it was saved under */
interface NamespaceObject {
    readonly epoch: number;
    readonly stored: StoredNamespace;
}

const encoder = new TextEncoder();
const decoder = new TextDecoder();
const encode = (value: unknown): Uint8Array => encoder.encode(JSON.stringify(value));
/** Revisions in keys sort as text: 12 digits */
const padded = (revision: number): string => String(revision).padStart(12, "0");

/** The key of a namespace's object, in its workspace's folder */
export const namespaceKey = (folder: string, address: string): string => `${folder}/state/${address}/namespace.json`;

/**
 * The statenet's record of namespaces in an object store (docs/design/statenet-persistence.md, "A namespace in its
 * folder"): each namespace is one object, `<workspace>/state/<address>/namespace.json`, holding the stored namespace and
 * its epoch, moved only by a put that names the tag it read; the changes of each save are also written once to
 * `log/<epoch>-<from>-<to>.json` beside it, for audit. A save under an older epoch than the object's is refused
 * (`FencedError`); one that landed already (`isResave`) writes nothing. A batch is written first as one object under
 * `<workspace>/batch/<owner>/`, then each namespace, then the batch is removed; a namespace of an owner is loaded only
 * after that owner's unfinished batches are rolled forward
 */
export class ObjectEpochStorage implements EpochStorage {
    /**
     * The tag and object of the namespaces this writer read or wrote last, at most `KNOWN_LIMIT`, the most recent last;
     * a reader keeps none (it never writes, and always reads afresh)
     */
    private readonly known = new Map<string, { etag: string; object: NamespaceObject } | null>();
    /** Owners whose unfinished batches were rolled forward by this storage */
    private readonly recovered = new Map<string, Promise<void>>();

    constructor(
        private readonly objects: ObjectStore,
        private readonly options: ObjectEpochStorageOptions
    ) {}

    async load(address: string): Promise<StoredNamespace | undefined> {
        const folder = await this.options.folderOf(address);
        if (folder === undefined) return undefined;
        await this.recover(folder, ownerOf(address));
        return (await this.read(folder, address))?.object.stored;
    }

    async save(address: string, stored: StoredNamespace, epoch: number): Promise<void> {
        await this.write(await this.folderFor(address), address, stored, epoch);
    }

    /** The folder a save goes to: a namespace no workspace holds cannot be saved */
    private async folderFor(address: string): Promise<string> {
        const folder = await this.options.folderOf(address);
        if (folder === undefined) throw new Error(`No workspace is recorded for ${address}`);
        return folder;
    }

    async saveBatch(saves: readonly BatchSave[]): Promise<void> {
        if (saves.length === 0) return;
        const first = saves[0] as BatchSave;
        // in every folder the batch touches (one owner's namespaces may be in several workspaces), so a load in any rolls it forward
        const folders = [...new Set(await Promise.all(saves.map((save) => this.folderFor(save.address))))];
        const name = `${ownerOf(first.address)}/${Date.now()}-${Math.random().toString(36).slice(2, 10)}.json`;
        // every namespace is checked before anything is written, so a fenced one leaves the batch unwritten
        for (const save of saves) {
            const found = await this.read(await this.folderFor(save.address), save.address);
            if (found !== undefined && save.epoch < found.object.epoch) throw new FencedError(save.address, save.epoch, found.object.epoch);
        }
        for (const folder of folders) await this.objects.put(`${folder}/batch/${name}`, encode({ saves }));
        for (const save of saves) await this.write(await this.folderFor(save.address), save.address, save.stored, save.epoch);
        for (const folder of folders) await this.objects.remove(`${folder}/batch/${name}`);
    }

    /** A namespace as one save of everything it holds, for an index that takes it again; undefined when there is none */
    async recordedOf(address: string): Promise<RecordedSave | undefined> {
        const folder = await this.options.folderOf(address);
        if (folder === undefined) return undefined;
        await this.recover(folder, ownerOf(address));
        const found = await this.read(folder, address);
        if (found === undefined) return undefined;
        const { epoch, stored } = found.object;
        return { folder, address, epoch, before: undefined, after: stored.state, revision: stored.revision, serial: serialOf(stored), changes: stored.log, requests: stored.requests ?? [] };
    }

    /** The epoch a namespace was last saved under; 0 when there is none */
    async epochOf(address: string): Promise<number> {
        const folder = await this.options.folderOf(address);
        return folder === undefined ? 0 : ((await this.read(folder, address))?.object.epoch ?? 0);
    }

    /** Removes a namespace whole; its log objects stay. With `epoch`, refused under one older than its newest */
    async remove(address: string, epoch?: number): Promise<void> {
        const folder = await this.options.folderOf(address);
        if (folder === undefined) return;
        const found = await this.read(folder, address);
        if (found === undefined) return;
        if (epoch !== undefined && epoch < found.object.epoch) throw new FencedError(address, epoch, found.object.epoch);
        await this.objects.remove(namespaceKey(folder, address));
        this.remember(address, null);
        await this.tell({ folder, address, epoch: found.object.epoch, before: found.object.stored.state, after: {}, revision: 0, serial: 0, changes: [], requests: [] });
    }

    /** The addresses saved under a prefix (which names one owner), in order */
    async addresses(prefix: string): Promise<string[]> {
        const folders = this.options.foldersOf === undefined ? [await this.options.folderOf(prefix)].filter((each) => each !== undefined) : await this.options.foldersOf(prefix);
        const found: string[] = [];
        for (const folder of folders) {
            const start = `${folder}/state/`;
            for (const each of await this.objects.list(`${start}${prefix}`)) if (each.key.endsWith("/namespace.json")) found.push(each.key.slice(start.length, -"/namespace.json".length));
        }
        return [...new Set(found)].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    }

    /** Runs `read` over the namespaces under a prefix. The record has no transactions: a namespace is read as it is then */
    async snapshot<T>(_prefix: string, read: (storage: ObjectEpochStorage) => Promise<T>): Promise<T> {
        return read(this);
    }

    private async read(folder: string, address: string): Promise<{ etag: string; object: NamespaceObject } | undefined> {
        const found = await this.objects.get(namespaceKey(folder, address));
        if (found === undefined) {
            this.remember(address, null);
            return undefined;
        }
        const entry = { etag: found.etag, object: JSON.parse(decoder.decode(found.bytes)) as NamespaceObject };
        this.remember(address, entry);
        return entry;
    }

    private remember(address: string, entry: { etag: string; object: NamespaceObject } | null): void {
        if (this.options.readOnly === true) return;
        this.known.delete(address);
        this.known.set(address, entry);
        if (this.known.size > KNOWN_LIMIT) this.known.delete(this.known.keys().next().value as string);
    }

    private async write(folder: string, address: string, stored: StoredNamespace, epoch: number): Promise<void> {
        for (let tries = 1; ; tries++) {
            const cached = this.known.get(address);
            const current = cached === undefined ? await this.read(folder, address) : cached ?? undefined;
            if (current !== undefined) {
                if (epoch < current.object.epoch) throw new FencedError(address, epoch, current.object.epoch);
                // a save sent again (after an aggregate restarted, or over another relay) is what landed: nothing to write
                if (epoch === current.object.epoch && isResave(stored, current.object.stored)) return;
            }
            const from = current?.object.stored.revision ?? 0;
            const fresh = stored.log.filter((logged) => logged.revision > from);
            // compacting is trimming (docs/design/instance-layers-and-history.md)
            const object: NamespaceObject = { epoch, stored: stored.history !== undefined && stored.history.length > HISTORY_WINDOW ? { ...stored, history: stored.history.slice(-HISTORY_WINDOW) } : stored };
            try {
                // the changes first: a namespace never names a revision whose changes are not in the record. The key names
                // the epoch, so a fenced writer never overwrites the log of the namespace's new holder
                if (fresh.length > 0) await this.objects.put(`${folder}/state/${address}/log/${padded(epoch)}-${padded(from + 1)}-${padded(stored.revision)}.json`, encode(fresh));
                const etag = await this.objects.put(namespaceKey(folder, address), encode(object), current === undefined ? { ifNoneMatch: "*" } : { ifMatch: current.etag });
                this.remember(address, { etag, object });
                await this.tell({ folder, address, epoch, before: current?.object.stored.state, after: stored.state, revision: stored.revision, serial: serialOf(stored), changes: fresh, requests: stored.requests ?? [] });
                return;
            } catch (error) {
                if (!(error instanceof PreconditionFailedError) || tries >= MOVED_TRIES) throw error;
                // another writer moved it: read it again, and let the epoch decide
                this.known.delete(address);
                report(CATEGORY, "%s moved under a save of epoch %s; reading it again (try %s)", [address, epoch, tries]);
            }
        }
    }

    /** Rolls an owner's unfinished batches forward, once per owner for this storage */
    private recover(folder: string, owner: string): Promise<void> {
        if (this.options.readOnly === true) return Promise.resolve();
        const once = `${folder}/${owner}`;
        let done = this.recovered.get(once);
        if (done === undefined) {
            done = (async () => {
                for (const { key } of await this.objects.list(`${folder}/batch/${owner}/`)) {
                    const batch = await this.objects.get(key);
                    if (batch !== undefined) {
                        const { saves } = JSON.parse(decoder.decode(batch.bytes)) as { saves: BatchSave[] };
                        for (const save of saves) {
                            try {
                                await this.write(await this.folderFor(save.address), save.address, save.stored, save.epoch);
                            } catch (error) {
                                if (!(error instanceof FencedError)) throw error;
                            }
                        }
                        report(CATEGORY, "Rolled an unfinished batch of %s forward: %s namespaces", [owner, saves.length]);
                    }
                    await this.objects.remove(key);
                }
            })();
            this.recovered.set(once, done);
            done.catch(() => this.recovered.delete(once));
        }
        return done;
    }

    private async tell(save: RecordedSave): Promise<void> {
        if (this.options.recorded === undefined) return;
        try {
            await this.options.recorded(save);
        } catch (error) {
            report(CATEGORY, "The index did not take revision %s of %s: %s", [save.revision, save.address, (error as Error).message]);
        }
    }
}

/** The owner an address is rooted at: its first segment */
const ownerOf = (address: string): string => address.split("/")[0] ?? address;
