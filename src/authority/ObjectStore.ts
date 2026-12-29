import type { ByteRange } from "./ByteTier.js";

/** A small object read whole, with the tag a conditional put names it by */
export interface TaggedObject {
    readonly bytes: Uint8Array;
    readonly etag: string;
}

/** What a conditional put requires: the object's current tag, or that there is no object */
export type PutCondition = { readonly ifMatch: string } | { readonly ifNoneMatch: "*" };

/** Thrown by `put` when its condition does not hold: another writer moved the object */
export class PreconditionFailedError extends Error {
    constructor(readonly key: string) {
        super(`The object ${key} changed`);
        this.name = "PreconditionFailedError";
    }
}

/**
 * Where the statenet keeps its record (docs/design/statenet-persistence.md): an object store by key, such as a bucket.
 * Byte contents stream through `write` and `read`; namespaces are small objects moved with `get` and a conditional
 * `put`. Keys are the callers': letters, digits, `.`, `/`, `_` and `-`
 */
export interface ObjectStore {
    /** A whole object with its tag; undefined when there is none */
    get(key: string): Promise<TaggedObject | undefined>;
    /** Writes a whole object, under a condition when given (`PreconditionFailedError` when it fails), and gives its tag */
    put(key: string, bytes: Uint8Array, condition?: PutCondition): Promise<string>;
    /** Writes an object from chunks, replacing one under the key; it is there whole once this answers */
    write(key: string, content: AsyncIterable<Uint8Array>): Promise<void>;
    /** The bytes of an object, or a range of them, both ends included; undefined when there is none */
    read(key: string, range?: ByteRange): Promise<AsyncIterable<Uint8Array> | undefined>;
    /** Copies an object to another key, the copy counting as just written */
    copy(from: string, to: string): Promise<void>;
    /** Removes an object; removing one that is not there is no error */
    remove(key: string): Promise<void>;
    /** The objects whose keys start with the prefix, with when each was last written (whole ms since the epoch) */
    list(prefix: string): Promise<readonly { readonly key: string; readonly writtenAt: number }[]>;
}

/** Objects in memory, for tests and a node that keeps nothing */
export const memoryObjectStore = (now: () => number = Date.now): ObjectStore & { readonly objects: Map<string, { bytes: Uint8Array; writtenAt: number; etag?: string }> } => {
    const objects = new Map<string, { bytes: Uint8Array; writtenAt: number; etag?: string }>();
    let tags = 0;
    const tagOf = (key: string): string => {
        const found = objects.get(key) as { bytes: Uint8Array; writtenAt: number; etag?: string };
        found.etag ??= `"m${++tags}"`;
        return found.etag;
    };
    return {
        objects,
        async get(key) {
            const found = objects.get(key);
            return found === undefined ? undefined : { bytes: found.bytes, etag: tagOf(key) };
        },
        async put(key, bytes, condition) {
            if (condition !== undefined) {
                const holds = "ifMatch" in condition ? objects.has(key) && tagOf(key) === condition.ifMatch : !objects.has(key);
                if (!holds) throw new PreconditionFailedError(key);
            }
            objects.set(key, { bytes: bytes.slice(), writtenAt: now(), etag: `"m${++tags}"` });
            return tagOf(key);
        },
        async write(key, content) {
            const chunks: Uint8Array[] = [];
            let size = 0;
            for await (const chunk of content) {
                chunks.push(chunk.slice());
                size += chunk.byteLength;
            }
            const bytes = new Uint8Array(size);
            let offset = 0;
            for (const chunk of chunks) {
                bytes.set(chunk, offset);
                offset += chunk.byteLength;
            }
            objects.set(key, { bytes, writtenAt: now() });
        },
        async read(key, range) {
            const found = objects.get(key);
            if (found === undefined) return undefined;
            const bytes = found.bytes.subarray(range?.start ?? 0, range === undefined ? undefined : range.end + 1);
            return (async function* () {
                yield bytes;
            })();
        },
        async copy(from, to) {
            const found = objects.get(from);
            if (found === undefined) throw new Error("No object to copy");
            objects.set(to, { bytes: found.bytes, writtenAt: now() });
        },
        async remove(key) {
            objects.delete(key);
        },
        async list(prefix) {
            return [...objects].filter(([key]) => key.startsWith(prefix)).map(([key, object]) => ({ key, writtenAt: object.writtenAt }));
        }
    };
};
