import type { ByteRange, BytesPut, ByteStore, StoredBytes } from "./ByteTier.js";
import { readAll } from "./ByteTier.js";

/** How long bytes go unread before they move to the cold tier: 90 days */
export const COLD_AFTER_MS = 90 * 24 * 60 * 60 * 1000;

/** The largest bytes moved between tiers in one piece: a record's limit */
const MAX_MOVE_BYTES = 100 * 1024 * 1024;

/**
 * The warm and cold tiers as one store (docs/design/statenet-media.md, "The node keeps the bytes in tiers"): puts go to
 * the warm store; a read finds the bytes warm, else cold, and bytes read from cold are stored warm again. `settle` moves
 * bytes unread for `idleMs` from warm to cold. When bytes were last read is kept in memory, so after a restart it is
 * when they were stored: bytes read since then go cold early, and the next read brings them back. Several servers over
 * one warm store each see only their own reads. A read that began before `settle` removes the warm copy may be cut
 * short; the reader reads again and finds the bytes cold
 */
export class TieredByteStore implements ByteStore {
    private readonly readAt = new Map<string, number>();

    constructor(
        private readonly warm: ByteStore,
        private readonly cold: ByteStore,
        private readonly now: () => number = Date.now
    ) {}

    put(owner: string, content: AsyncIterable<Uint8Array> | Uint8Array, maxBytes: number): Promise<BytesPut> {
        return this.warm.put(owner, content, maxBytes);
    }

    async stat(owner: string, hash: string): Promise<StoredBytes | undefined> {
        return (await this.warm.stat(owner, hash)) ?? (await this.cold.stat(owner, hash));
    }

    async open(owner: string, hash: string, range?: ByteRange): Promise<AsyncIterable<Uint8Array> | undefined> {
        const warm = await this.warm.open(owner, hash, range);
        if (warm !== undefined) {
            this.readAt.set(`${owner}/${hash}`, this.now());
            return warm;
        }
        const cold = await this.cold.open(owner, hash);
        if (cold === undefined) return undefined;
        this.readAt.set(`${owner}/${hash}`, this.now());
        // read back up whole, then served from warm: the range a reader asked for is the warm store's to cut. The cold
        // copy goes only once the warm store holds the same bytes
        const bytes = await readAll(cold);
        const put = await this.warm.put(owner, bytes, MAX_MOVE_BYTES);
        if (put.kind === "stored" && put.hash === hash) await this.cold.remove(owner, hash);
        return (await this.warm.open(owner, hash, range)) ?? (async function* () { yield range === undefined ? bytes : bytes.subarray(range.start, range.end + 1); })();
    }

    async remove(owner: string, hash: string, storedAtMost?: number): Promise<boolean> {
        const warm = await this.warm.remove(owner, hash, storedAtMost);
        const cold = await this.cold.remove(owner, hash, storedAtMost);
        if (warm || cold) this.readAt.delete(`${owner}/${hash}`);
        return warm || cold;
    }

    async list(owner: string): Promise<readonly StoredBytes[]> {
        const warm = await this.warm.list(owner);
        const seen = new Set(warm.map((stored) => stored.hash));
        return [...warm, ...(await this.cold.list(owner)).filter((stored) => !seen.has(stored.hash))];
    }

    async cleanUp(owner: string, before: number): Promise<number> {
        return (await this.warm.cleanUp(owner, before)) + (await this.cold.cleanUp(owner, before));
    }

    exclusive<T>(owner: string, work: () => Promise<T>): Promise<T | undefined> {
        return this.warm.exclusive === undefined ? work() : this.warm.exclusive(owner, work);
    }

    /**
     * Moves the owner's bytes unread and not stored again for `idleMs` from warm to cold; answers how many moved. Bytes
     * stored again while they move stay warm
     */
    async settle(owner: string, idleMs: number = COLD_AFTER_MS): Promise<number> {
        const before = this.now() - idleMs;
        let moved = 0;
        for (const stored of await this.warm.list(owner)) {
            if (Math.max(stored.storedAt, this.readAt.get(`${owner}/${stored.hash}`) ?? 0) > before) continue;
            const content = await this.warm.open(owner, stored.hash);
            if (content === undefined) continue;
            const put = await this.cold.put(owner, content, MAX_MOVE_BYTES);
            if (put.kind !== "stored" || put.hash !== stored.hash) continue;
            // read while it moved: it stays warm, and the cold copy goes
            if ((this.readAt.get(`${owner}/${stored.hash}`) ?? 0) > before) {
                await this.cold.remove(owner, stored.hash);
                continue;
            }
            if (await this.warm.remove(owner, stored.hash, stored.storedAt)) {
                this.readAt.delete(`${owner}/${stored.hash}`);
                moved++;
            }
        }
        return moved;
    }
}

/** Whether a store has a cold tier to settle bytes into */
export const isTiered = (store: ByteStore): store is TieredByteStore => store instanceof TieredByteStore;
