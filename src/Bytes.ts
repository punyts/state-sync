import type { JsonValue } from "./Change.js";

/**
 * Byte values (docs/design/statenet-media.md, "Every byte is state"): a string of more than `BYTE_VALUE_MIN` bytes at a
 * block (`pixels.r<n>.c<n>`), segment (`segments.s<n>.bytes`) or `init` path. A reader sees it as base64url text
 * (a block's as `<compression>:<base64url>`); the change log, history, undo, requests and sync carry it as a byte
 * reference, `{ "@bytes": "<sha-256 hex>", "size": <bytes>, "prefix"?: "<compression>" }`, and a reader that needs the
 * bytes reads them from its node by path (`read`). This module is free of DOM and Node code.
 */

/** The fewest bytes a byte value holds: a string at a byte path of this many bytes or fewer stays as it is */
export const BYTE_VALUE_MIN = 1024;

/** The most bytes one byte value holds (a segment is at most 2 MiB) */
export const MAX_BYTE_VALUE = 2 * 1024 * 1024;

/** The most bytes one record's byte values hold together (100 MiB): an upload, or a live record appended to */
export const MAX_RECORD_BYTES = 100 * 1024 * 1024;

/** The record a segment's bytes belong to: the path above its `segments`, or undefined at another path */
export const recordOfSegment = (path: string): string | undefined => {
    const steps = path.split(".");
    const n = steps.length;
    return n >= 4 && steps[n - 1] === "bytes" && SEGMENT_STEP.test(steps[n - 2] as string) && steps[n - 3] === "segments" ? steps.slice(0, n - 3).join(".") : undefined;
};

/** The key of a byte reference that names its hash */
export const BYTE_REF_KEY = "@bytes";

/** A byte value as the log, history and sync carry it */
export interface ByteRef {
    readonly "@bytes": string;
    readonly size: number;
    /** A block's compression (`deflate`, `webp`); its text is `<prefix>:<base64url>` */
    readonly prefix?: string;
}

const HASH = /^[0-9a-f]{64}$/;
const PREFIX = /^[a-z][a-z0-9]{0,15}$/;
const BASE64URL = /^[A-Za-z0-9_-]*$/;
const BLOCK_STEP = /^r(0|[1-9][0-9]*)$/;
const COLUMN_STEP = /^c(0|[1-9][0-9]*)$/;
const SEGMENT_STEP = /^s(0|[1-9][0-9]*)$/;

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/** Whether a value is a byte reference: its hash, a whole size and at most a prefix, nothing else */
export const isByteRef = (value: unknown): value is ByteRef => {
    if (!isRecord(value)) return false;
    const keys = Object.keys(value);
    if (keys.some((key) => key !== BYTE_REF_KEY && key !== "size" && key !== "prefix")) return false;
    const size = value.size;
    return typeof value[BYTE_REF_KEY] === "string" && HASH.test(value[BYTE_REF_KEY] as string) &&
        typeof size === "number" && Number.isSafeInteger(size) && size > 0 && size <= MAX_BYTE_VALUE &&
        (value.prefix === undefined || (typeof value.prefix === "string" && PREFIX.test(value.prefix)));
};

/** The hash a byte reference names */
export const hashOfRef = (ref: ByteRef): string => ref[BYTE_REF_KEY];

/** Whether a path is one a byte value may be at: a block, a segment's bytes or an `init` */
export const isBytePath = (path: string): boolean => {
    const steps = path.split(".");
    const last = steps[steps.length - 1];
    if (last === "init") return steps.length > 1;
    const n = steps.length;
    if (n >= 3 && last === "bytes" && SEGMENT_STEP.test(steps[n - 2] as string) && steps[n - 3] === "segments") return true;
    return n >= 3 && COLUMN_STEP.test(last as string) && BLOCK_STEP.test(steps[n - 2] as string) && steps[n - 3] === "pixels";
};

/** Whether a path is a segment's bytes, which a reader reads in windows rather than as soon as it holds the record */
export const isSegmentPath = (path: string): boolean => {
    const steps = path.split(".");
    const n = steps.length;
    return n >= 3 && steps[n - 1] === "bytes" && SEGMENT_STEP.test(steps[n - 2] as string) && steps[n - 3] === "segments";
};

const CODES = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
const DECODE = new Int16Array(128).fill(-1);
for (let index = 0; index < CODES.length; index++) DECODE[CODES.charCodeAt(index)] = index;

/** Base64url without padding */
export const encodeBase64Url = (bytes: Uint8Array): string => {
    let text = "";
    let index = 0;
    for (; index + 2 < bytes.length; index += 3) {
        const n = ((bytes[index] as number) << 16) | ((bytes[index + 1] as number) << 8) | (bytes[index + 2] as number);
        text += CODES[n >> 18] + CODES[(n >> 12) & 63] + CODES[(n >> 6) & 63] + CODES[n & 63];
    }
    const rest = bytes.length - index;
    if (rest === 1) {
        const n = (bytes[index] as number) << 16;
        text += CODES[n >> 18] + CODES[(n >> 12) & 63];
    }
    else if (rest === 2) {
        const n = ((bytes[index] as number) << 16) | ((bytes[index + 1] as number) << 8);
        text += CODES[n >> 18] + CODES[(n >> 12) & 63] + CODES[(n >> 6) & 63];
    }
    return text;
};

/** The bytes of base64url text (padding allowed), or undefined when it is not base64url */
export const decodeBase64Url = (text: string): Uint8Array | undefined => {
    const body = text.replace(/=+$/, "");
    if (body.length % 4 === 1 || !BASE64URL.test(body)) return undefined;
    const bytes = new Uint8Array(Math.floor((body.length * 3) / 4));
    let out = 0;
    let buffer = 0;
    let bits = 0;
    for (let index = 0; index < body.length; index++) {
        buffer = (buffer << 6) | (DECODE[body.charCodeAt(index)] as number);
        bits += 6;
        if (bits >= 8) {
            bits -= 8;
            bytes[out++] = (buffer >> bits) & 255;
        }
    }
    return bytes;
};

/**
 * The bytes of a value at a byte path, with its prefix, when the value is a byte value: text of more than
 * `BYTE_VALUE_MIN` bytes, base64url or `<prefix>:<base64url>`. Undefined for anything else (a colour block, short text)
 */
export const bytesOfText = (value: unknown): { bytes: Uint8Array; prefix?: string } | undefined => {
    // a byte value is at least BYTE_VALUE_MIN bytes, so at least 4/3 as many characters
    if (typeof value !== "string" || value.length <= Math.floor((BYTE_VALUE_MIN * 4) / 3)) return undefined;
    const colon = value.indexOf(":");
    const prefix = colon < 0 ? undefined : value.slice(0, colon);
    if (prefix !== undefined && !PREFIX.test(prefix)) return undefined;
    const bytes = decodeBase64Url(colon < 0 ? value : value.slice(colon + 1));
    if (bytes === undefined || bytes.length <= BYTE_VALUE_MIN || bytes.length > MAX_BYTE_VALUE) return undefined;
    return prefix === undefined ? { bytes } : { bytes, prefix };
};

/** The text a reader sees for a byte value */
export const textOfBytes = (bytes: Uint8Array, prefix?: string): string => (prefix === undefined ? encodeBase64Url(bytes) : `${prefix}:${encodeBase64Url(bytes)}`);

/**
 * Walks a value written at a path and calls `visit` with the full path of each string at a byte path and each byte
 * reference; `visit` answers the value to put there (or undefined to keep it). Answers a copy only when one changed
 */
export const mapByteValues = (value: JsonValue | undefined, path: string, visit: (path: string, value: string | ByteRef) => JsonValue | undefined): JsonValue | undefined => {
    const walk = (node: JsonValue, at: string): JsonValue => {
        if (isByteRef(node) || (typeof node === "string" && isBytePath(at))) {
            return visit(at, node as string | ByteRef) ?? node;
        }
        if (Array.isArray(node)) {
            let changed = false;
            const items = node.map((item, index) => {
                const next = walk(item, `${at}.${index}`);
                if (next !== item) changed = true;
                return next;
            });
            return changed ? items : node;
        }
        if (isRecord(node)) {
            let copy: { [key: string]: JsonValue } | undefined;
            for (const [key, inner] of Object.entries(node)) {
                const next = walk(inner as JsonValue, `${at}.${key}`);
                if (next !== inner) {
                    copy ??= { ...(node as { [key: string]: JsonValue }) };
                    copy[key] = next;
                }
            }
            return copy ?? node;
        }
        return node;
    };
    return value === undefined ? undefined : walk(value, path);
};

/** Every byte reference in a value with its path */
export const byteRefsIn = (value: JsonValue | undefined, path = "$"): { path: string; ref: ByteRef }[] => {
    const found: { path: string; ref: ByteRef }[] = [];
    mapByteValues(value, path, (at, inner) => {
        if (typeof inner !== "string") found.push({ path: at, ref: inner });
        return undefined;
    });
    return found;
};

/** Adds the hash and size of every byte reference anywhere in a value (state, history, requests) to `into` */
export const addByteHashes = (value: unknown, into: Map<string, number>): Map<string, number> => {
    const visit = (node: unknown): void => {
        if (Array.isArray(node)) {
            for (const item of node) visit(item);
            return;
        }
        if (!isRecord(node)) return;
        if (isByteRef(node)) {
            into.set(hashOfRef(node), node.size);
            return;
        }
        for (const inner of Object.values(node)) visit(inner);
    };
    visit(value);
    return into;
};

/** The keys of an ordered map in a window: `count` keys from `from` (from the first when absent) */
export const windowKeys = (map: unknown, from: string | undefined, count: number): string[] => {
    if (!isRecord(map)) return [];
    const keys = Object.keys(map);
    const start = from === undefined ? 0 : keys.indexOf(from);
    return start < 0 ? [] : keys.slice(start, start + Math.max(0, count));
};
