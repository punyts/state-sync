import type { ByteRange } from "./ByteTier.js";

/**
 * Where a byte store keeps the contents of its byte values when they are not in its own database: an object store by
 * key, such as a bucket (docs/design/statenet-media.md, "Byte contents in an object store"). The store that uses it keeps
 * what it knows of each value (size, when stored) itself; an object is only its bytes. Keys are the store's: letters,
 * digits, `/`, `_` and `-`
 */
export interface ByteObjects {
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
export const memoryByteObjects = (now: () => number = Date.now): ByteObjects & { readonly objects: Map<string, { bytes: Uint8Array; writtenAt: number }> } => {
    const objects = new Map<string, { bytes: Uint8Array; writtenAt: number }>();
    return {
        objects,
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
