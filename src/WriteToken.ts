import { compilePattern, mayTouch, pathSteps, patternCovers, type PathPattern } from "@punyts/state";
import type { TokenScope, WriteTokenClaims } from "./Messages.js";

/**
 * The write token's helpers that a browser and a node both need (docs/design/statenet-write-token.md): what a scope
 * holds, whether two scopes overlap, the texts a device signs, a token's claims, and a device key.
 * Nothing here needs Node: the key is WebCrypto's
 */

/** Bytes as base64url, without padding */
export const toBase64Url = (bytes: Uint8Array): string => {
    let binary = "";
    for (const byte of bytes) {
        binary += String.fromCharCode(byte);
    }
    return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
};

/** The bytes of a base64url text */
export const fromBase64Url = (text: string): Uint8Array => {
    const binary = atob(text.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((text.length + 3) % 4));
    return Uint8Array.from(binary, (character) => character.charCodeAt(0));
};

/**
 * A token pattern read (`$`, `$.screens.*.children`, `$.data.records.**`): its steps of keys and `*`. A last `**`
 * reaches any depth, the path before it included, so it is dropped (`$.data.**` covers what `$.data` does, and `$.**`
 * is `$`). Undefined when it is not a pattern, or captures
 */
export const readTokenPattern = (source: unknown): PathPattern | undefined => {
    if (typeof source !== "string") {
        return undefined;
    }
    const trimmed = source === "$.**" ? "$" : source.endsWith(".**") ? source.slice(0, -3) : source;
    if (trimmed === "$") {
        return { source: "$", steps: [] };
    }
    const pattern = compilePattern(trimmed);
    return pattern === undefined || pattern.steps.some((step) => step.kind === "capture") ? undefined : pattern;
};

/** The pattern as a path of steps, `*` kept as a step: what an access check of the whole pattern asks for */
export const tokenPatternPath = (pattern: PathPattern): string =>
    pattern.steps.length === 0 ? "$" : `$.${pattern.steps.map((step) => (step.kind === "literal" ? step.text : "*")).join(".")}`;

/**
 * Whether two patterns overlap: some path matches both, or a path one matches is an ancestor of one the other matches.
 * Step by step, a key meets the same key or `*`; a pattern that ends first holds everything under it
 */
export const patternsOverlap = (a: PathPattern, b: PathPattern): boolean =>
    a.steps.every((step, index) => {
        const other = b.steps[index];
        return other === undefined || step.kind !== "literal" || other.kind !== "literal" || step.text === other.text;
    });

/** Whether a path is in what a pattern holds: at or below one of its matches */
export const patternHolds = (pattern: PathPattern, path: string): boolean => patternCovers(pattern, path);

/** Whether a change at a path touches what a pattern holds: it is in it, or replaces or removes an ancestor of it */
export const patternTouches = (pattern: PathPattern, path: string): boolean => mayTouch(pattern, pathSteps(path));

const isAddress = (address: unknown): address is string =>
    typeof address === "string" && address.split("/").length >= 2 && !address.split("/").some((segment) => segment === "");

/** A scope read: its owner, and the patterns of each namespace it holds (`$` alone for a whole one) */
export interface ReadScope {
    readonly owner: string;
    readonly namespaces: ReadonlyMap<string, readonly PathPattern[]>;
}

/**
 * Reads a scope: entries of one owner, each an address with a pattern, or a prefix with `$` and the addresses under it
 * that are taken. Undefined when it is not one
 */
export const scopeOf = (scope: unknown): ReadScope | undefined => {
    if (!Array.isArray(scope) || scope.length === 0) {
        return undefined;
    }
    const owners = new Set<string>();
    const namespaces = new Map<string, PathPattern[]>();
    const add = (address: string, pattern: PathPattern) => {
        namespaces.set(address, [...(namespaces.get(address) ?? []), pattern]);
    };
    for (const entry of scope as Array<{ address?: unknown; prefix?: unknown; pattern?: unknown; addresses?: unknown } | null>) {
        const pattern = readTokenPattern(entry?.pattern);
        if (entry === null || typeof entry !== "object" || pattern === undefined) {
            return undefined;
        }
        if ("address" in entry) {
            if (!isAddress(entry.address)) {
                return undefined;
            }
            owners.add(entry.address.split("/")[0] as string);
            add(entry.address, pattern);
            continue;
        }
        const prefix = entry.prefix;
        const addresses = entry.addresses;
        if (typeof prefix !== "string" || !prefix.endsWith("/") || prefix.slice(0, -1).split("/").some((segment) => segment === "") || pattern.steps.length > 0 ||
            !Array.isArray(addresses) || addresses.length === 0 || !addresses.every((address) => isAddress(address) && address.startsWith(prefix) && address.length > prefix.length)) {
            return undefined;
        }
        owners.add(prefix.split("/")[0] as string);
        for (const address of addresses as string[]) {
            add(address, pattern);
        }
    }
    if (owners.size !== 1) {
        return undefined;
    }
    //a namespace held whole needs no other pattern
    for (const [address, patterns] of namespaces) {
        if (holdsWhole(patterns)) {
            namespaces.set(address, [{ source: "$", steps: [] }]);
        }
    }
    return { owner: [...owners][0] as string, namespaces };
};

/** Whether patterns hold a namespace whole: its device orders every change of it */
export const holdsWhole = (patterns: readonly PathPattern[]): boolean => patterns.some((pattern) => pattern.steps.length === 0);

/** Each scope read once: a token over a seed holds thousands of namespaces, and each asks for its patterns */
const readScopes = new WeakMap<object, ReadScope | undefined>();

/** The patterns a token holds of a namespace; empty for one it does not cover */
export const heldPatterns = (claims: Pick<WriteTokenClaims, "scope">, address: string): readonly PathPattern[] => {
    const scope: unknown = claims.scope;
    if (scope === null || typeof scope !== "object") {
        return [];
    }
    if (!readScopes.has(scope)) {
        readScopes.set(scope, scopeOf(scope));
    }
    return readScopes.get(scope)?.namespaces.get(address) ?? [];
};

/**
 * Whether two scopes overlap: an address both cover with patterns that overlap, an address of one under a prefix of the
 * other, or prefixes one under the other
 */
export const scopesOverlap = (a: TokenScope, b: TokenScope): boolean =>
    a.some((one) =>
        b.some((other) => {
            if ("address" in one && "address" in other) {
                const left = readTokenPattern(one.pattern);
                const right = readTokenPattern(other.pattern);
                return one.address === other.address && (left === undefined || right === undefined || patternsOverlap(left, right));
            }
            if ("prefix" in one && "prefix" in other) {
                return one.prefix.startsWith(other.prefix) || other.prefix.startsWith(one.prefix);
            }
            const prefix = "prefix" in one ? one.prefix : (other as { readonly prefix: string }).prefix;
            const address = "address" in one ? one.address : (other as { readonly address: string }).address;
            return address.startsWith(prefix);
        })
    );

/** What a take is signed over besides its scope: the lease, the grant and who asks */
export interface TakeTerms {
    readonly offline: boolean;
    readonly grant?: string;
    /** The person the device is signed in as: the node checks it against its session */
    readonly subject: string;
}

/** The text a device signs to take a token: everything it asks for, and the time it asks */
export const takeProofText = (scope: TokenScope, at: number, terms: TakeTerms): string =>
    `token-take\n${JSON.stringify({ scope, offline: terms.offline, grant: terms.grant ?? null, subject: terms.subject })}\n${at}`;

/**
 * The digest of what a message about a held token carries (its batches and grant), SHA-256 in base64url: the device's
 * proof signs it, so its changes cannot be swapped on the way
 */
export const tokenBodyDigest = async (body: { readonly batches?: unknown; readonly grant?: unknown }): Promise<string> =>
    toBase64Url(new Uint8Array(await globalThis.crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify({ batches: body.batches ?? [], grant: body.grant ?? null })))));

/** The text a device signs for a message about a token it holds: its type, the token, its sequence and its body */
export const tokenProofText = (type: string, id: string, seq: number, digest: string): string => `${type}\n${id}\n${seq}\n${digest}`;

/** The claims of a token without checking its signature (the node that signed it checks it), or undefined */
export const readWriteToken = (token: string): WriteTokenClaims | undefined => {
    const [body, signature, rest] = token.split(".");
    if (body === undefined || signature === undefined || rest !== undefined) {
        return undefined;
    }
    try {
        const claims = JSON.parse(new TextDecoder().decode(fromBase64Url(body))) as WriteTokenClaims;
        return typeof claims === "object" && claims !== null && typeof claims.id === "string" && typeof claims.owner === "string" &&
            Array.isArray(claims.scope) && typeof claims.device === "string" && typeof claims.until === "number"
            ? claims
            : undefined;
    }
    catch {
        return undefined;
    }
};

/** A device's key: its public part, which a token is bound to, and what signs with its private part */
export interface DeviceKey {
    /** Ed25519, SPKI DER in base64url */
    readonly publicKey: string;
    /** The signature of a text, base64url */
    sign(text: string): Promise<string>;
}

/**
 * A new device key, made with WebCrypto (Ed25519), in a browser or in Node. Its private part cannot be exported; a
 * device that keeps it across reloads keeps the `CryptoKey` (IndexedDB can)
 */
export const createDeviceKey = async (): Promise<DeviceKey> => {
    const pair = (await globalThis.crypto.subtle.generateKey({ name: "Ed25519" }, false, ["sign", "verify"])) as CryptoKeyPair;
    const spki = new Uint8Array(await globalThis.crypto.subtle.exportKey("spki", pair.publicKey));
    return {
        publicKey: toBase64Url(spki),
        sign: async (text) => toBase64Url(new Uint8Array(await globalThis.crypto.subtle.sign({ name: "Ed25519" }, pair.privateKey, new TextEncoder().encode(text))))
    };
};
