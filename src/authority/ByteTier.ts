import { createHash } from "node:crypto";
import { report } from "@punyts/core";
import type { ByteRef } from "../Bytes.js";

/**
 * Where a node keeps byte values (docs/design/statenet-media.md, "The node keeps the bytes in tiers"). The warm tier is a
 * `ByteStore`, bytes keyed by owner and SHA-256 hash and never shared across owners (statenet's files, statenet-pg's
 * Postgres); the hot tier is `ByteTier`'s memory, which holds bytes being read and those not yet stored. A reader never
 * sees a tier: it reads a byte value by the path that holds it
 */

/** The most bytes one owner's byte values keep together (1 GiB) */
export const MAX_OWNER_BYTES = 1024 * 1024 * 1024;

/** The most bytes the hot tier keeps of values already stored (256 MiB); bytes not yet stored are always kept */
export const MAX_HOT_BYTES = 256 * 1024 * 1024;

/**
 * How long bytes no state, history entry or pending request refers to are kept (24 hours), counted both from when they
 * were stored and from when the collection first saw them unreferenced
 */
export const BYTES_GRACE_MS = 24 * 60 * 60 * 1000;

/** How long a put cut short (a crash) may leave its partial bytes before `cleanUp` removes them (1 hour) */
export const BYTES_PARTIAL_MS = 60 * 60 * 1000;

/** How many bytes of the start of a put `put` answers, for a type check by magic number */
export const BYTES_HEAD = 4096;

/** The hash of bytes: SHA-256 as 64 lower-case hex digits */
export const BYTES_HASH = /^[0-9a-f]{64}$/;

/** Bytes the warm tier holds */
export interface StoredBytes {
    readonly hash: string;
    readonly size: number;
    /** When they were stored, or last stored again (whole ms since the epoch) */
    readonly storedAt: number;
}

export type BytesPut =
    | { readonly kind: "stored"; readonly hash: string; readonly size: number; readonly head: Uint8Array; readonly created: boolean; readonly storedAt: number }
    | { readonly kind: "too-large" }
    | { readonly kind: "empty" };

/** A byte range, both ends included */
export interface ByteRange {
    readonly start: number;
    readonly end: number;
}

/** The warm tier: bytes by owner and hash */
export interface ByteStore {
    /** Stores bytes for an owner, hashing them as they arrive; more than `maxBytes` keeps nothing. The same bytes are kept once */
    put(owner: string, content: AsyncIterable<Uint8Array> | Uint8Array, maxBytes: number): Promise<BytesPut>;
    stat(owner: string, hash: string): Promise<StoredBytes | undefined>;
    /** The bytes, or a range of them; undefined when the owner holds none under the hash */
    open(owner: string, hash: string, range?: ByteRange): Promise<AsyncIterable<Uint8Array> | undefined>;
    /** Removes bytes; false when there were none, or they were stored (again) after `storedAtMost` */
    remove(owner: string, hash: string, storedAtMost?: number): Promise<boolean>;
    list(owner: string): Promise<readonly StoredBytes[]>;
    /** Removes what puts started before `before` and never finished left behind; answers how many */
    cleanUp(owner: string, before: number): Promise<number>;
    /** Runs `work` while no other server of the same store runs work for the owner, or answers undefined at once */
    exclusive?<T>(owner: string, work: () => Promise<T>): Promise<T | undefined>;
}

/** Whether a name is an owner a store keeps bytes for: a safe name on every platform */
export const isBytesOwner = (owner: string): boolean => /^[A-Za-z0-9_-]{1,200}$/.test(owner);

/** Reads chunks into one array */
export const readAll = async (content: AsyncIterable<Uint8Array>): Promise<Uint8Array> => {
    const chunks: Uint8Array[] = [];
    let size = 0;
    for await (const chunk of content) {
        chunks.push(chunk);
        size += chunk.byteLength;
    }
    const bytes = new Uint8Array(size);
    let offset = 0;
    for (const chunk of chunks) {
        bytes.set(chunk, offset);
        offset += chunk.byteLength;
    }
    return bytes;
};

/** A put's content as chunks */
export const chunksOf = (content: AsyncIterable<Uint8Array> | Uint8Array): AsyncIterable<Uint8Array> =>
    content instanceof Uint8Array
        ? (async function* () {
              yield content;
          })()
        : content;

/** The SHA-256 of bytes in hex */
export const hashBytes = (bytes: Uint8Array): string => createHash("sha256").update(bytes).digest("hex");

/** A byte store in memory, for tests and a node without storage */
export const createMemoryByteStore = (now: () => number = Date.now): ByteStore => {
    const owners = new Map<string, Map<string, { bytes: Uint8Array; storedAt: number }>>();
    const of = (owner: string) => {
        let found = owners.get(owner);
        if (found === undefined) {
            found = new Map();
            owners.set(owner, found);
        }
        return found;
    };
    return {
        put: async (owner, content, maxBytes) => {
            const bytes = await readAll(chunksOf(content));
            if (bytes.byteLength === 0) return { kind: "empty" };
            if (bytes.byteLength > maxBytes) return { kind: "too-large" };
            const hash = hashBytes(bytes);
            const held = of(owner);
            const created = !held.has(hash);
            const storedAt = now();
            held.set(hash, { bytes: held.get(hash)?.bytes ?? bytes.slice(), storedAt });
            return { kind: "stored", hash, size: bytes.byteLength, head: bytes.slice(0, BYTES_HEAD), created, storedAt };
        },
        stat: async (owner, hash) => {
            const found = owners.get(owner)?.get(hash);
            return found === undefined ? undefined : { hash, size: found.bytes.byteLength, storedAt: found.storedAt };
        },
        open: async (owner, hash, range) => {
            const found = owners.get(owner)?.get(hash);
            if (found === undefined) return undefined;
            const bytes = range === undefined ? found.bytes : found.bytes.subarray(range.start, range.end + 1);
            return chunksOf(bytes.slice());
        },
        remove: async (owner, hash, storedAtMost) => {
            const held = owners.get(owner);
            const found = held?.get(hash);
            if (found === undefined || (storedAtMost !== undefined && found.storedAt > storedAtMost)) return false;
            held?.delete(hash);
            return true;
        },
        list: async (owner) => [...(owners.get(owner) ?? new Map<string, { bytes: Uint8Array; storedAt: number }>()).entries()].map(([hash, found]) => ({ hash, size: found.bytes.byteLength, storedAt: found.storedAt })),
        cleanUp: async () => 0
    };
};

interface HotEntry {
    readonly owner: string;
    readonly hash: string;
    readonly bytes: Uint8Array;
    /** Not yet in the warm tier: kept until `flush` stores it */
    pending: boolean;
}

/** The category of the byte tiers' reports: owners, counts and sizes, never hashes or bytes */
const CATEGORY = "state-sync.bytes";

const keyOf = (owner: string, hash: string) => `${owner}:${hash}`;

/**
 * The hot tier over a warm `ByteStore`, shared by every authority of a node. `hold` takes bytes an authority is
 * committing (hashed at once, stored on the next `flush`, which the authority runs before it saves the namespace, so a
 * saved reference always has its bytes); `read` serves bytes from memory or the store and keeps them in memory, and
 * `readAhead` loads the bytes a reader is about to need. Bytes already stored leave memory oldest first once
 * `maxHotBytes` is passed. It keeps each owner's hashes and usage in memory (`load`), so quota and reference checks are
 * synchronous
 */
export class ByteTier {
    private readonly hot = new Map<string, HotEntry>();
    private hotBytes = 0;
    private readonly known = new Map<string, Map<string, number>>();
    private readonly loaded = new Set<string>();
    private readonly loading = new Map<string, Promise<void>>();
    private readonly flushing = new Map<string, Promise<void>>();
    /** By owner: hashes it refers to whose bytes another owner holds, by that owner, copied at the next flush */
    private readonly borrowed = new Map<string, Map<string, string>>();
    private readonly maxHotBytes: number;
    private readonly maxOwnerBytes: number;

    constructor(
        readonly store: ByteStore,
        options: { readonly maxHotBytes?: number; readonly maxOwnerBytes?: number } = {}
    ) {
        this.maxHotBytes = options.maxHotBytes ?? MAX_HOT_BYTES;
        this.maxOwnerBytes = options.maxOwnerBytes ?? MAX_OWNER_BYTES;
    }

    /** Learns an owner's hashes and usage from the store, once */
    load(owner: string): Promise<void> {
        if (this.loaded.has(owner)) return Promise.resolve();
        let loading = this.loading.get(owner);
        if (loading === undefined) {
            loading = this.store.list(owner).then((listed) => {
                const hashes = this.known.get(owner) ?? new Map<string, number>();
                for (const stored of listed) hashes.set(stored.hash, stored.size);
                this.known.set(owner, hashes);
                this.loaded.add(owner);
                this.loading.delete(owner);
            }, (error: unknown) => {
                this.loading.delete(owner);
                throw error;
            });
            this.loading.set(owner, loading);
        }
        return loading;
    }

    /** The bytes an owner's byte values keep together */
    usage(owner: string): number {
        let total = 0;
        for (const size of this.known.get(owner)?.values() ?? []) total += size;
        return total;
    }

    /** Whether an owner holds bytes under a hash, here or in the store */
    knows(owner: string, hash: string): boolean {
        return this.known.get(owner)?.has(hash) === true;
    }

    /**
     * Takes bytes an owner commits: their reference, or undefined when they would take the owner past its quota. Known
     * bytes cost no quota
     */
    hold(owner: string, bytes: Uint8Array, prefix?: string): ByteRef | undefined {
        const hash = hashBytes(bytes);
        let hashes = this.known.get(owner);
        if (hashes === undefined) {
            hashes = new Map();
            this.known.set(owner, hashes);
        }
        if (!hashes.has(hash) && this.usage(owner) + bytes.byteLength > this.maxOwnerBytes) {
            report(CATEGORY, "Refused %s bytes of %s: over its quota", [bytes.byteLength, owner]);
            return undefined;
        }
        hashes.set(hash, bytes.byteLength);
        //known bytes are stored again too: the put renews their time in the store, so a collection that listed them as
        //unreferenced does not remove them, and bytes another server removed come back
        this.keep({ owner, hash, bytes: bytes.slice(), pending: true });
        return prefix === undefined ? { "@bytes": hash, size: bytes.byteLength } : { "@bytes": hash, size: bytes.byteLength, prefix };
    }

    /**
     * Whether an owner may refer to a hash: it holds the bytes, or another owner this tier has loaded holds them, which
     * are then held for this owner too, copied at its next flush (a record carried from one owner's namespace to
     * another's: an app moved into an org, a copied part). Refused past the owner's quota
     */
    adopt(owner: string, hash: string, size?: number): boolean {
        const mineSize = this.known.get(owner)?.get(hash);
        if (mineSize !== undefined) return size === undefined || size === mineSize;
        for (const entry of this.hot.values()) {
            if (entry.hash === hash) return (size === undefined || size === entry.bytes.byteLength) && this.hold(owner, entry.bytes) !== undefined;
        }
        for (const [other, hashes] of this.known) {
            const held = hashes.get(hash);
            if (other === owner || held === undefined || (size !== undefined && size !== held)) continue;
            if (this.usage(owner) + held > this.maxOwnerBytes) return false;
            let mine = this.known.get(owner);
            if (mine === undefined) {
                mine = new Map();
                this.known.set(owner, mine);
            }
            mine.set(hash, held);
            let lent = this.borrowed.get(owner);
            if (lent === undefined) {
                lent = new Map();
                this.borrowed.set(owner, lent);
            }
            lent.set(hash, other);
            return true;
        }
        return false;
    }

    /** Stores every pending byte value of an owner; a failure leaves them pending and throws */
    flush(owner: string): Promise<void> {
        const running = this.flushing.get(owner) ?? Promise.resolve();
        const next = running.catch(() => undefined).then(async () => {
            const pending = [...this.hot.values()].filter((entry) => entry.owner === owner && entry.pending);
            for (const entry of pending) {
                const put = await this.store.put(owner, entry.bytes, entry.bytes.byteLength);
                if (put.kind !== "stored") throw new Error(`The byte store refused a value of ${owner}: ${put.kind}`);
                entry.pending = false;
            }
            const lent = this.borrowed.get(owner);
            for (const [hash, from] of [...(lent ?? [])]) {
                const bytes = await this.read(from, hash);
                if (bytes === undefined) throw new Error(`Bytes ${owner} refers to are gone from ${from}`);
                const put = await this.store.put(owner, bytes, bytes.byteLength);
                if (put.kind !== "stored") throw new Error(`The byte store refused a value of ${owner}: ${put.kind}`);
                lent?.delete(hash);
            }
            if (pending.length > 0) report(CATEGORY, "Stored %s byte values of %s", [pending.length, owner]);
            this.trim();
        });
        this.flushing.set(owner, next);
        return next;
    }

    /** The bytes under a hash, from memory or the store; undefined when the owner holds none */
    async read(owner: string, hash: string): Promise<Uint8Array | undefined> {
        const held = this.hot.get(keyOf(owner, hash));
        if (held !== undefined) {
            //used again: the newest in the order bytes leave memory
            this.hot.delete(keyOf(owner, hash));
            this.hot.set(keyOf(owner, hash), held);
            return held.bytes;
        }
        const from = this.borrowed.get(owner)?.get(hash);
        if (from !== undefined) return this.read(from, hash);
        const opened = await this.store.open(owner, hash);
        if (opened === undefined) return undefined;
        const bytes = await readAll(opened);
        this.keep({ owner, hash, bytes, pending: false });
        return bytes;
    }

    /** Loads bytes a reader is about to need into memory, without waiting */
    readAhead(owner: string, hashes: readonly string[]): void {
        for (const hash of hashes) {
            if (!this.hot.has(keyOf(owner, hash))) void this.read(owner, hash).catch(() => undefined);
        }
    }

    /** Forgets bytes the collection removed from the store */
    forget(owner: string, hash: string): void {
        this.known.get(owner)?.delete(hash);
        const held = this.hot.get(keyOf(owner, hash));
        if (held !== undefined && !held.pending) {
            this.hot.delete(keyOf(owner, hash));
            this.hotBytes -= held.bytes.byteLength;
        }
    }

    /** Bytes in memory, for reports and tests */
    hotSize(): number {
        return this.hotBytes;
    }

    private keep(entry: HotEntry): void {
        const key = keyOf(entry.owner, entry.hash);
        const before = this.hot.get(key);
        if (before !== undefined) {
            this.hotBytes -= before.bytes.byteLength;
            entry.pending ||= before.pending;
            this.hot.delete(key);
        }
        this.hot.set(key, entry);
        this.hotBytes += entry.bytes.byteLength;
        this.trim();
    }

    private trim(): void {
        for (const [key, entry] of this.hot) {
            if (this.hotBytes <= this.maxHotBytes) return;
            if (entry.pending) continue;
            this.hot.delete(key);
            this.hotBytes -= entry.bytes.byteLength;
        }
    }
}
