import { createPrivateKey, createPublicKey, generateKeyPairSync, randomUUID, sign, verify } from "node:crypto";
import type { KeyObject } from "node:crypto";
import { compilePattern, pathSteps, patternContains, patternCovers, stepAdmits, type PathPattern } from "@punyts/state";
import { RECORD_INNER_STEPS } from "../Bytes.js";

/**
 * What a grant lets its subject do under its pattern: read, write, ask for a write that waits for a decision (request),
 * or add an item where none was without changing any item that is there (add; the namespace says what an item is,
 * `checkChange`'s `addAt`)
 */
export type GrantRight = "read" | "write" | "request" | "add";

/**
 * A right to read or write the paths a pattern covers under one owner (docs/design/statenet-permissions.md, "Tokens"),
 * signed by its issuer's key. It is made from a permission entry and names it, so revoking the entry ends it. A grant
 * the owner issues is a root; one a subject passes on embeds the grant it came from as `parent`, and may only narrow it
 */
export interface GrantClaims {
    /** The permission entry it was made from: what a revocation names */
    readonly entry: string;
    /** The id of the key that signed it */
    readonly kid: string;
    /** Who gave it: the owner for a root, the subject of `parent` for one passed on */
    readonly issuer: string;
    /** Who may use it: a person, an org or a node */
    readonly subject: string;
    /** The owner whose tree it is in: the `$` of its pattern */
    readonly owner: string;
    /** The path pattern it covers, with everything below each match: `$`, `$.apps.a1`, `$.apps.*.files`, `$.data.{set}` */
    readonly pattern: string;
    readonly rights: readonly GrantRight[];
    /** When it was signed and when it stops working, in milliseconds since the epoch */
    readonly issued: number;
    readonly expires: number;
    /** The token of the grant it was passed on from */
    readonly parent?: string;
    /**
     * When the permission entry it was made from ends, for a token that lives shorter than its entry; absent, the entry
     * ends when the token expires. A request made with it waits no longer than this, and no longer than the chain's
     */
    readonly lasts?: number;
    /** How long a request made with it waits for a decision, at most `MAX_REQUEST_MS`; absent, the authority's own life */
    readonly requestMs?: number;
}

/** The longest a request may wait for a decision: 30 days */
export const MAX_REQUEST_MS = 30 * 24 * 60 * 60 * 1000;

/** A public key, as the directory gives it: whose it is, and when it stopped signing */
export interface GrantKey {
    readonly ownerId: string;
    /** The public key, SPKI DER in base64url */
    readonly publicKey: string;
    /** Grants issued after this verify no longer; those before it verify until they expire */
    readonly retiredAt?: number;
}

export interface GrantContext {
    /** The public key of a key id; undefined when there is none */
    readonly keyOf: (kid: string) => GrantKey | undefined;
    readonly now: number;
    /** Whether an entry was revoked */
    readonly revoked?: (entry: string) => boolean;
}

export type GrantCheck =
    | {
          readonly ok: true;
          readonly grant: GrantClaims;
          readonly chain: readonly string[];
          /** When the earliest entry of the chain ends (`lasts`, else the token's expiry) */
          readonly lasts: number;
          /** The shortest `requestMs` of the chain; undefined when none says */
          readonly requestMs?: number;
      }
    | { readonly ok: false; readonly reason: string };

/** The most grants in one chain */
export const MAX_GRANT_DEPTH = 8;

const encode = (bytes: Uint8Array | string): string => Buffer.from(bytes).toString("base64url");
const decode = (text: string): Buffer => Buffer.from(text, "base64url");

/** The owner of an address: its first segment */
export const ownerOfAddress = (address: string): string => address.split("/")[0] ?? "";

/**
 * Where a path of a namespace is in its owner's tree: the address's segments after the owner lead to the namespace, so
 * `$.notes` of `alice/apps/a1` is `$.apps.a1.notes` of `alice`
 */
export const addressPath = (address: string, path: string): { readonly owner: string; readonly path: string } => {
    const [owner = "", ...base] = address.split("/");
    const steps = [...base, ...pathSteps(path)];
    return { owner, path: steps.length === 0 ? "$" : `$.${steps.join(".")}` };
};

/**
 * A grant's pattern read: `$` is the whole tree; undefined when it is not a pattern, or when it ends inside a record
 * (a step `init`, `segments` or `pixels`): a record is granted whole (docs/design/statenet-media.md)
 */
export const grantPattern = (source: string): PathPattern | undefined =>
    source === "$" ? { source, steps: [] } : source.split(".").some((step) => RECORD_INNER_STEPS.includes(step)) ? undefined : compilePattern(source);

/**
 * How far a pattern reaches at a path: `covers` when the path is at or below one of its matches, `below` when the path
 * is above a match (a read of it gets only what the pattern matches), `none` when it is beside every match
 */
export const patternReach = (pattern: PathPattern, path: string): "covers" | "below" | "none" => {
    if (patternCovers(pattern, path)) {
        return "covers";
    }
    const steps = pathSteps(path);
    return steps.length < pattern.steps.length && steps.every((step, index) => stepAdmits(pattern.steps[index] as PathPattern["steps"][number], step)) ? "below" : "none";
};

/** A new signing key: its private part (PKCS#8 DER) and its public part (SPKI DER), both base64url */
export const generateGrantKey = (): { privateKey: string; publicKey: string } => {
    const { privateKey, publicKey } = generateKeyPairSync("ed25519");
    return {
        privateKey: encode(privateKey.export({ format: "der", type: "pkcs8" })),
        publicKey: encode(publicKey.export({ format: "der", type: "spki" }))
    };
};

const privateKeyOf = (key: string | KeyObject): KeyObject => (typeof key === "string" ? createPrivateKey({ key: decode(key), format: "der", type: "pkcs8" }) : key);
const publicKeyOf = (key: string): KeyObject => createPublicKey({ key: decode(key), format: "der", type: "spki" });

/** Signs a grant's claims with a private key; the token is the claims and the signature, each base64url */
export const signGrant = (claims: Omit<GrantClaims, "entry"> & { entry?: string }, privateKey: string | KeyObject): string => {
    const full: GrantClaims = { ...claims, entry: claims.entry ?? randomUUID() };
    const body = encode(JSON.stringify(full));
    return `${body}.${encode(sign(null, Buffer.from(body), privateKeyOf(privateKey)))}`;
};

/** The claims of a token without checking it, or undefined when it is not one */
export const readGrant = (token: string): GrantClaims | undefined => {
    const [body] = token.split(".");
    try {
        const claims = JSON.parse(decode(body ?? "").toString("utf8")) as GrantClaims;
        return typeof claims === "object" && claims !== null && typeof claims.entry === "string" && typeof claims.owner === "string" && typeof claims.pattern === "string" ? claims : undefined;
    }
    catch {
        return undefined;
    }
};

/**
 * Checks a grant and the chain it came from: every signature by its issuer's key (a key retired before a grant was
 * issued does not count), the root issued by the owner, each grant passed on by the subject of the one before and no
 * wider than it (the same owner, a pattern it contains, rights among, an expiry no later), nothing expired, no entry
 * in the chain revoked. Answers the grant with the entries of its chain, root last
 */
export const verifyGrant = (token: string, context: GrantContext, depth = 0): GrantCheck => {
    if (depth >= MAX_GRANT_DEPTH) {
        return { ok: false, reason: `a grant chain is at most ${MAX_GRANT_DEPTH} long` };
    }
    const [body, signature, rest] = token.split(".");
    const claims = readGrant(token);
    if (body === undefined || signature === undefined || rest !== undefined || claims === undefined) {
        return { ok: false, reason: "not a grant" };
    }
    const pattern = grantPattern(claims.pattern);
    if (pattern === undefined) {
        return { ok: false, reason: "not a pattern" };
    }
    const key = context.keyOf(claims.kid);
    if (key === undefined) {
        return { ok: false, reason: "signed with a key nobody knows" };
    }
    let signed = false;
    try {
        signed = verify(null, Buffer.from(body), publicKeyOf(key.publicKey), decode(signature));
    }
    catch {
        signed = false;
    }
    if (!signed) {
        return { ok: false, reason: "the signature does not match" };
    }
    if (key.ownerId !== claims.issuer) {
        return { ok: false, reason: "signed by someone other than its issuer" };
    }
    if (key.retiredAt !== undefined && claims.issued > key.retiredAt) {
        return { ok: false, reason: "signed with a retired key" };
    }
    if (claims.expires <= context.now || (claims.lasts !== undefined && claims.lasts <= context.now)) {
        return { ok: false, reason: "expired" };
    }
    if (context.revoked?.(claims.entry) === true) {
        return { ok: false, reason: "revoked" };
    }
    if (claims.parent === undefined) {
        if (claims.issuer !== claims.owner) {
            return { ok: false, reason: "a grant must come from the owner, or be passed on from one that does" };
        }
        return { ok: true, grant: claims, chain: [claims.entry], ...lifeOf(claims) };
    }
    const parent = verifyGrant(claims.parent, context, depth + 1);
    if (!parent.ok) {
        return parent;
    }
    const from = parent.grant;
    if (from.subject !== claims.issuer) {
        return { ok: false, reason: "passed on by someone the grant was not given to" };
    }
    if (from.owner !== claims.owner || !patternContains(grantPattern(from.pattern) as PathPattern, pattern) || !claims.rights.every((right) => from.rights.includes(right)) || claims.expires > from.expires) {
        return { ok: false, reason: "wider than the grant it was passed on from" };
    }
    const own = lifeOf(claims);
    const requestMs = own.requestMs === undefined ? parent.requestMs : parent.requestMs === undefined ? own.requestMs : Math.min(own.requestMs, parent.requestMs);
    return { ok: true, grant: claims, chain: [claims.entry, ...parent.chain], lasts: Math.min(own.lasts, parent.lasts), ...(requestMs !== undefined && { requestMs }) };
};

/** How long a grant's entry lasts and how long its requests wait, as one grant of a chain says */
const lifeOf = (claims: GrantClaims): { lasts: number; requestMs?: number } => {
    const requestMs = typeof claims.requestMs === "number" && claims.requestMs > 0 ? Math.min(claims.requestMs, MAX_REQUEST_MS) : undefined;
    return { lasts: typeof claims.lasts === "number" ? claims.lasts : claims.expires, ...(requestMs !== undefined && { requestMs }) };
};

/** Who is asking, and the grants they present: the owner of an address needs none for it */
export interface Access {
    readonly subject: string;
    /**
     * The tokens the subject holds rights by, one per permission entry (docs/design/statenet-record-field-rights.md):
     * a right holds when any of them gives it. Revoking an entry ends only its own token
     */
    readonly grants?: readonly string[];
    /**
     * The agent acting for the subject, by its id, when the session is an agent's: access is still checked as the
     * subject's, and the changes it makes name the agent as their actor
     */
    readonly agent?: string;
}

/** Who a change made with an access is by: its agent when an agent acts, else its subject; undefined without access */
export const actorOf = (access: Access | undefined): string | undefined => access?.agent ?? access?.subject;

/** What `checkAccess` answers when the right holds */
export interface AccessAllowed {
    readonly ok: true;
    /** When the right lapses: the grant's expiry; Infinity for the owner */
    readonly expires: number;
    /** When the entries the right rests on end, which a request made with it waits no longer than; Infinity for the owner */
    readonly lasts: number;
    /** How long a request made with it waits, from its grants; undefined for the authority's own life */
    readonly requestMs?: number;
    /** The entries the right rests on */
    readonly chain: readonly string[];
    /**
     * A read of a path above the grant's matches: the grant's pattern, in the owner's tree, which cuts what the reader
     * gets to the parts it matches (`cutTo`)
     */
    readonly cut?: PathPattern;
}

/**
 * Whether an access may use a right at a path of an address: the owner always, anyone else with a grant that checks,
 * is theirs, is for the address's owner, has the right, and whose pattern covers the path. A read of a path above the
 * pattern's matches is allowed too, cut to what the pattern matches; a write never is. Of several grants, one that
 * covers the path is taken before one that cuts it
 */
export const checkAccess = (access: Access | undefined, need: { readonly address: string; readonly path: string; readonly right: GrantRight }, context: GrantContext): AccessAllowed | { readonly ok: false; readonly reason: string } => {
    const at = addressPath(need.address, need.path);
    if (access !== undefined && access.subject === at.owner) {
        return { ok: true, expires: Number.POSITIVE_INFINITY, lasts: Number.POSITIVE_INFINITY, chain: [] };
    }
    if (access?.grants === undefined || access.grants.length === 0) {
        return { ok: false, reason: `a ${need.right} of ${need.address} needs a grant` };
    }
    let cut: AccessAllowed | undefined;
    let refused: string | undefined;
    for (const token of access.grants) {
        const checked = verifyGrant(token, context);
        if (!checked.ok) {
            refused ??= checked.reason;
            continue;
        }
        const { grant } = checked;
        const reach = grant.subject === access.subject && grant.owner === at.owner && grant.rights.includes(need.right) ? patternReach(grantPattern(grant.pattern) as PathPattern, at.path) : "none";
        if (reach === "none" || (reach === "below" && need.right !== "read")) {
            continue;
        }
        const allowed: AccessAllowed = {
            ok: true,
            expires: grant.expires,
            lasts: checked.lasts,
            ...(checked.requestMs !== undefined && { requestMs: checked.requestMs }),
            chain: checked.chain,
            ...(reach === "below" ? { cut: grantPattern(grant.pattern) as PathPattern } : {})
        };
        if (reach === "covers") {
            return allowed;
        }
        cut ??= allowed;
    }
    return cut ?? { ok: false, reason: refused !== undefined && access.grants.length === 1 ? refused : `the grants do not let ${access.subject} ${need.right} ${need.path} of ${need.address}` };
};

/** What `checkChange` answers for a change it lets through: applied (`write`) or kept as a request (`request`) */
export interface ChangeAllowed {
    readonly ok: true;
    readonly right: "write" | "request";
    /** The access the change rests on: a request waits no longer than it lasts */
    readonly allowed: AccessAllowed;
}

const isPlainObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

const sameJson = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);

/**
 * The paths a change alters, from the value at its path before (`before`) to after (`after`), at most `depth` steps
 * below the change's path: a value at that depth, an array or a scalar is compared whole. A new object is followed
 * into its keys (a new record needs each of its fields); an object that goes is one path (removing a record needs the
 * record), as is one that becomes something else
 */
export const touchedPaths = (path: string, before: unknown, after: unknown, depth: number): string[] => {
    if (sameJson(before, after)) {
        return [];
    }
    if (depth <= 0 || !isPlainObject(after) || (before !== undefined && !isPlainObject(before))) {
        return [path];
    }
    const was = (before ?? {}) as Record<string, unknown>;
    const keys = [...new Set([...Object.keys(was), ...Object.keys(after)])];
    return keys.flatMap((key) => touchedPaths(path === "$" ? `$.${key}` : `${path}.${key}`, was[key], after[key], depth - 1));
};

/**
 * Whether an access may make a change, and how (docs/design/statenet-record-field-rights.md): applied when a write
 * grant covers its path; otherwise, when the access holds grants on parts below the path, checked by what it alters
 * (`touchedPaths` of the value before and after, which `values` gives only when needed, down to the deepest such grant): applied when
 * a write covers every altered path, kept as one request when `request` covers the rest, refused naming the first path
 * neither covers. Without grants below, a request covering the path keeps the change as a request
 */
export const checkChange = (
    access: Access | undefined,
    need: {
        readonly address: string;
        readonly path: string;
        readonly values: () => { readonly before: unknown; readonly after: unknown };
        /**
         * What an item of the namespace is, as a pattern of its paths (`$.data.records.*` for a dataset's records): an
         * `add` grant covering an item lets a change make that item, and everything in it, where nothing was. Absent,
         * `add` gives nothing
         */
        readonly addAt?: string;
    },
    context: GrantContext
): ChangeAllowed | { readonly ok: false; readonly reason: string } => {
    const whole = { address: need.address, path: need.path };
    const writes = checkAccess(access, { ...whole, right: "write" }, context);
    if (writes.ok) {
        return { ok: true, right: "write", allowed: writes };
    }
    const at = addressPath(need.address, need.path);
    const below = (access?.grants ?? []).flatMap((token) => {
        const claims = readGrant(token);
        const pattern = claims === undefined ? undefined : grantPattern(claims.pattern);
        return claims !== undefined && pattern !== undefined && claims.subject === access?.subject && claims.owner === at.owner && (claims.rights.includes("write") || claims.rights.includes("request")) && patternReach(pattern, at.path) === "below" ? [pattern] : [];
    });
    const changeSteps = pathSteps(need.path);
    const item = need.addAt === undefined ? undefined : grantPattern(need.addAt);
    const adding = item !== undefined && item.steps.length >= changeSteps.length && (access?.grants ?? []).some((token) => {
        const claims = readGrant(token);
        return claims !== undefined && claims.subject === access?.subject && claims.owner === at.owner && claims.rights.includes("add");
    });
    const asks = checkAccess(access, { ...whole, right: "request" }, context);
    if (below.length === 0 && !adding) {
        return asks.ok ? { ok: true, right: "request", allowed: asks } : writes;
    }
    const depth = Math.max(0, ...below.map((pattern) => pattern.steps.length - pathSteps(at.path).length), adding && item !== undefined ? item.steps.length - changeSteps.length : 0);
    let wrote: AccessAllowed | undefined;
    let asked: AccessAllowed | undefined;
    const { before, after } = need.values();
    /** The add right a path rests on: it is in an item at or below the change's path that held nothing before */
    const added = (path: string): AccessAllowed | undefined => {
        if (!adding || item === undefined) {
            return undefined;
        }
        const steps = pathSteps(path).slice(0, item.steps.length);
        if (steps.length < item.steps.length || !steps.every((step, index) => stepAdmits(item.steps[index] as PathPattern["steps"][number], step))) {
            return undefined;
        }
        let held: unknown = before;
        for (const step of steps.slice(changeSteps.length)) {
            held = isPlainObject(held) ? held[step] : undefined;
        }
        if (held !== undefined) {
            return undefined;
        }
        const allowed = checkAccess(access, { address: need.address, path: steps.length === 0 ? "$" : `$.${steps.join(".")}`, right: "add" }, context);
        return allowed.ok ? allowed : undefined;
    };
    for (const path of touchedPaths(need.path, before, after, depth)) {
        const write = checkAccess(access, { address: need.address, path, right: "write" }, context);
        if (write.ok) {
            wrote ??= write;
            continue;
        }
        const add = added(path);
        if (add !== undefined) {
            wrote ??= add;
            continue;
        }
        const ask = asks.ok ? asks : checkAccess(access, { address: need.address, path, right: "request" }, context);
        if (!ask.ok) {
            return { ok: false, reason: `${access?.subject ?? "nobody"} may not write ${path} of ${need.address}` };
        }
        asked ??= ask;
    }
    if (asked !== undefined) {
        return { ok: true, right: "request", allowed: asked };
    }
    // nothing altered, or every altered path written: applied
    return { ok: true, right: "write", allowed: wrote ?? { ok: true, expires: context.now, lasts: context.now, chain: [] } };
};

/** Revoked entries, each kept until the grants made from it would have expired */
export class RevocationList {
    private readonly revoked = new Map<string, number>();

    add(entry: string, expires: number): void {
        this.revoked.set(entry, Math.max(expires, this.revoked.get(entry) ?? 0));
    }

    has(entry: string): boolean {
        return this.revoked.has(entry);
    }

    /** Forgets the entries whose grants have expired by now */
    prune(now: number): void {
        for (const [entry, expires] of this.revoked) {
            if (expires <= now) {
                this.revoked.delete(entry);
            }
        }
    }

    get size(): number {
        return this.revoked.size;
    }
}
