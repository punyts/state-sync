import { isReported, report } from "@punyts/core";
import { createStore, type Store } from "@punyts/state";
import { applyChange, copyJson } from "../Apply.js";
import type { ActedChange, Change, JsonValue, RevisedChange } from "../Change.js";
import { type AckMessage, type HelloMessage, type RequestErrorCode, type RequestStatus, type SyncMessage, type SyncRequest } from "../Messages.js";
import { SERVER_PATH, isAtOrBelow, isChangePath } from "../Paths.js";
import { syncSnapshot } from "../Snapshot.js";
import { DEFAULT_SYNC_LIMITS, parseMessage, type SyncLimits } from "../Validate.js";
import { createSyncWire, type SyncWire } from "../Wire.js";
import { serialOf, type AppliedChange, type HistoryEntry, type NamespaceStorage, type StoredNamespace, type StoredRequest } from "./NamespaceStorage.js";
import { mayTouch, pathSteps, patternCovers, type PathPattern } from "@punyts/state";
import { actorOf, checkAccess, checkChange, grantPattern, type Access, type AccessAllowed, type GrantContext } from "./Grants.js";
import { decryptServerBranch, encryptServerBranch } from "./ServerCrypto.js";
import { MAX_BYTE_VALUE, MAX_RECORD_BYTES, byteRefsIn, recordOfBytePath, recordOfSegment, recordRootAbove, recordWriteProblem, bytesOfText, hashOfRef, mapByteValues, windowKeys, type ByteRef } from "../Bytes.js";

/** The longest text a byte value can be: base64url of `MAX_BYTE_VALUE` bytes and a short prefix */
const MAX_BYTE_TEXT = Math.ceil((MAX_BYTE_VALUE * 4) / 3) + 32;
import type { ByteEntry, ReadMessage } from "../Messages.js";
import type { ByteTier } from "./ByteTier.js";

/** The error codes an authority sends besides those of parseMessage (which also refuses another protocol version) */
export type AuthorityErrorCode = "wrong-namespace" | "no-hello";

/** One client connection, as the caller's WebSocket server gives it */
export interface AuthorityConnection {
    /** A message for the client as the sync wire writes it: `hello` and `error` as text, the rest as bytes */
    send: (data: string | Uint8Array) => void;
    close: () => void;
}

/** What the caller passes the connection's events to */
export interface AuthoritySession {
    /** A message from the client, as it arrived: text or bytes (`createSyncWire`) */
    receive: (data: string | Uint8Array) => void;
    /** The connection closed */
    close: () => void;
}

export interface AuthorityOptions {
    namespace: string;
    storage: NamespaceStorage;
    /** The state at revision 0 when the storage holds nothing; empty by default */
    initial?: { [key: string]: JsonValue };
    /** The most recent changes kept for catching clients up; 1000 by default */
    logLength?: number;
    /** The most recent applied change ids remembered; 10000 by default, never fewer than the log */
    appliedLength?: number;
    limits?: Partial<SyncLimits>;
    /**
     * The 32-byte key $.server is encrypted with at rest (AES-256-GCM, a fresh nonce per value), from configuration;
     * never stored or logged. Without it the authority keeps no $.server: a server write there throws, and a stored or
     * initial state with one is refused
     */
    serverKey?: Uint8Array;
    /**
     * Accepts client changes and server writes below a parent that does not exist and creates the missing parents as
     * empty objects; such a change is rejected (a write throws) by default. For sparse states, such as the articulation of
     * $.app only where a user changed it
     */
    createParents?: boolean;
    /**
     * Ephemeral paths ("$."-prefixed, "*" matching one segment), such as a pointer or presence: a change at or below one
     * is applied and pushed like any other, marked ephemeral, but never saved, and never holds up the durable watermark
     */
    ephemeral?: readonly string[];
    /**
     * Secret paths (a node's `@secret`, "$."-prefixed, "*" matching one segment), such as a password field: a client
     * change at or below one goes through access and server logic like any other, and is then acked as `passed`
     * and handed to the `onApplied` handlers only. It is never applied to the state, logged, pushed, saved or
     * kept as a request
     */
    secret?: readonly string[];
    /**
     * How many client changes are kept to undo (a person's app instance, docs/design/state-definitions-and-instances.md);
     * 0, the default, keeps none. A client's `undo` writes back what the newest change's path held before it, a `redo`
     * writes the newest undone change again; both are server writes, so every client gets them as changes and no server
     * logic runs for them. A new client change clears what was undone. Ephemeral and secret changes are never kept. The
     * history is saved with the namespace; a change that falls out of it stays in the state
     */
    history?: number;
    /**
     * Paths kept out of the undo history ("$."-prefixed, "*" matching one segment; a node's `@history: "none"`), such
     * as a scroll position or a selection: a change at or below one is applied, pushed and saved like any other, but is
     * never kept to undo, and a stored history entry at one is dropped on load
     */
    noHistory?: readonly string[];
    /**
     * The most changes held that are not saved yet; 10000 by default. While a save does not land (a node with no link to
     * its aggregate), changes are held; past this many a client change is rejected and a server write throws, ephemeral
     * changes excepted, until a save lands. A refusal tries a failed save again
     */
    maxUnsaved?: number;
    /**
     * Checks every client change against its connection's access (`connect`) at the owner node: the owner of `address`
     * writes freely, anyone else needs a write grant that covers the path, checked at each change, so a revoked grant
     * stops working at once. Without it the caller decides who connects
     */
    access?: {
        address: string;
        context: () => GrantContext;
        /** What an item of the namespace is, which an `add` grant makes where none was (`checkChange`): `$.data.records.*` for a dataset */
        addAt?: string;
    };
    /**
     * Requests (docs/design/statenet-requests.md), with `access`: a change from a session that may request
     * and not write its path waits as a request until the owner, or someone who may read and write the path, decides it
     */
    requests?: RequestOptions;
    /**
     * Where the namespace's byte values are kept (docs/design/statenet-media.md, "Every byte is state"): with it, a byte
     * value written by anyone is committed, logged, kept in history and sent as its reference, the bytes go to `tier`
     * under `owner` before the namespace is saved, and clients read them with `read`. Without it byte values stay in
     * the state as they are written
     */
    bytes?: { readonly tier: ByteTier; readonly owner: string };
}

export interface RequestOptions {
    /** How long a request waits for a decision; 7 days by default, never past the grant that allowed it */
    lifeMs?: number;
    /** How long a decided request is kept, so its requester learns the decision; 30 days by default */
    keepMs?: number;
    /** The most pending requests of one requester; 50 by default */
    perRequester?: number;
    /** The most pending requests of the namespace; 1000 by default */
    max?: number;
    /** How often expiry and revocation are checked while the authority runs; a minute by default */
    sweepMs?: number;
    /** The clock, in milliseconds since the epoch; Date.now by default */
    now?: () => number;
}

/** A decision on a request: by someone who may decide it (approve, reject), or by its requester (withdraw) */
export interface RequestDecision {
    id: string;
    action: "approve" | "reject" | "withdraw";
    /** A rejection's note for the requester */
    note?: string;
}

/** What a decision came to: the request's status after it, or why it was not made */
export type DecisionOutcome =
    | { ok: true; status: Exclude<RequestStatus, "pending"> }
    | { ok: false; code: RequestErrorCode; reason: string };

/** What a change handler gets */
export interface ChangeContext {
    /** The client's change, as adjusted by the handlers before this one */
    change: Change;
    /** The client id of the hello on the change's connection */
    clientId: string;
    /** A copy of the value at a path of the current state, $.server included */
    get: (path: string) => JsonValue | undefined;
    /** One of the changes since the change's base is at, above or below its path, or the base is older than the log */
    stale: boolean;
    /** The logged changes after the change's base, oldest first */
    since: RevisedChange[];
    /** An approved request: who asked and when, and who approved it */
    request?: { by: string; at: number; approvedBy: string };
    /**
     * Who the change is by: the subject of the session's access (the person, for an agent acting for them) and its
     * actor (the agent when one acts, else the subject); for an approved request, who asked. Absent without access
     */
    by?: { subject?: string; actor?: string };
}

/** A handler's answer; undefined applies the change */
export type ChangeVerdict =
    | { result: "apply" }
    | { result: "adjust"; value: JsonValue }
    | { result: "reject"; reason: string }
    | undefined;

/** Server logic for client changes; synchronous, so changes stay in arrival order */
export type ChangeHandler = (context: ChangeContext) => ChangeVerdict;

/** Server logic that runs after a client change was committed and acknowledged */
export type AppliedHandler = (change: RevisedChange, clientId: string) => void;

/** Server logic for a client's emit */
export type EmitHandler = (name: string, value: JsonValue | undefined, clientId: string) => void;

/**
 * A device holds the write token for the namespace, or part of it (docs/design/statenet-write-token.md): it orders every
 * change of what it holds, so the authority orders none of them. A client change there that passes access goes to the
 * device, and is answered once the device ordered it, or the node did after the token ended
 */
export interface AuthorityHold {
    /**
     * What the device holds: the paths at or below these patterns' matches. Without them it holds the whole namespace;
     * with them the authority orders the rest, and folds in what the device ordered (`fold`)
     */
    readonly patterns?: readonly PathPattern[];
    divert: (change: Change, from: { clientId: string; access?: Access }) => Promise<Omit<AckMessage, "type">>;
}

/** A save of a held namespace that its holder's node makes itself (one aggregate batch over several namespaces) */
export interface HeldSave {
    readonly stored: StoredNamespace;
    /** The save landed: the namespace is durable up to its revision */
    readonly landed: () => void;
}

/** A write made by server logic */
/** A write of the node's own code; `actor` names the person or agent it writes for, absent for the node's own logic */
export type ServerWrite = Pick<Change, "path" | "op" | "value"> & { readonly actor?: string };

export interface Authority {
    readonly namespace: string;
    /** Takes a client connection; the caller passes its messages and its close to the session */
    connect: (connection: AuthorityConnection, access?: Access) => AuthoritySession;
    /**
     * A change as a session's would be handled, for a caller that orders changes itself (an owner node), answered at
     * once
     */
    submit: (change: Change, from: { clientId: string; access?: Access }) => Omit<AckMessage, "type">;
    /**
     * A change as a session's would be handled, answered when it is: at once, or, while a device holds the namespace,
     * once the device ordered it. `asRequest` keeps it as a request whatever the writer's right (a device's change
     * after its token was fenced), which needs write or request
     */
    order: (change: Change, from: { clientId: string; access?: Access }, options?: { asRequest?: boolean }) => Promise<Omit<AckMessage, "type">>;
    /**
     * A device takes the write token for the namespace, or part of it (`hold.patterns`). Held whole: from now on client
     * changes go to `hold.divert`, server writes, undo, redo and approving a request are refused, and nothing is saved
     * but through `heldSave`. Held in part: the same for a change that touches the part (in it, or replacing or removing
     * an ancestor of it), and the authority orders and saves the rest. Throws when a device holds the namespace whole, or
     * a hold of it whole meets one of a part
     */
    hold: (hold: AuthorityHold) => void;
    /** The token ended: the authority orders again what the hold held, from the last change the device sent */
    release: (hold: AuthorityHold) => void;
    /** Whether a device holds the whole namespace */
    held: () => boolean;
    /**
     * Why changes the device holding a part ordered cannot be folded in, or undefined when they can: tried in order on a
     * copy of the state, each must be in the part (or, one in `gated`, touch it), at a sync path that is not server-only or secret, have its parent,
     * and pass the change handlers unchanged (but those in `gated`). Changes already applied are skipped
     */
    checkFold: (hold: AuthorityHold, changes: readonly ActedChange[], gated?: ReadonlySet<string>) => string | undefined;
    /**
     * Changes the device holding a part ordered, folded into the namespace's history under its next revisions: applied,
     * logged, saved and pushed to every client. Checked whole first (`checkFold`, which throws), and put back whole when
     * applying fails. Each is logged as by its `actor`, which the node sets (the token's holder, or the writer of a change it
     * forwarded). Returns the revision of each; a change applied already keeps its revision
     */
    fold: (hold: AuthorityHold, changes: readonly ActedChange[], gated?: ReadonlySet<string>) => number[];
    /**
     * Why changes the device holding the namespace ordered cannot be accepted, or undefined when they can: tried in
     * order on a copy of the state, each must follow the revision before it, be at a sync path that is not
     * server-only or secret, have its parent, and pass the change handlers unchanged (but those in `gated`: other
     * writers' changes the handlers passed before they went to the device). Changes at or below the current revision
     * are ones sent again and are skipped
     */
    check: (changes: readonly RevisedChange[], gated?: ReadonlySet<string>) => string | undefined;
    /**
     * Changes the device holding the namespace ordered, at its revisions: each applied, logged and pushed to every
     * client as the authority's own. They are checked whole first (`check`), which throws before anything is applied,
     * and a failure while applying puts everything back, so a batch lands whole or not at all. Each is logged as by its
     * `actor`, which the node sets as for `fold`. Returns the revision
     */
    accept: (changes: readonly RevisedChange[], gated?: ReadonlySet<string>) => number;
    /** The namespace as it is saved, for the holder's node to save it with others in one batch */
    heldSave: () => HeldSave;
    /** Decides a request as `access` (the owner, someone who may read and write its path, or its requester) */
    decide: (decision: RequestDecision, access?: Access) => DecisionOutcome;
    /** Copies of the requests: pending, and decided ones still kept */
    requests: () => StoredRequest[];
    /**
     * Registers server logic for client changes at, below or above the paths a pattern matches ("*" matches one
     * segment); returns the function that removes it
     */
    onChange: (pattern: string, handler: ChangeHandler) => () => void;
    /**
     * Registers server logic that runs after a client change was committed and acknowledged, with the change as
     * applied; it may make server writes. Returns the function that removes it
     */
    onApplied: (handler: AppliedHandler) => () => void;
    /** Registers server logic for client emits; returns the function that removes it */
    onEmit: (handler: EmitHandler) => () => void;
    /**
     * Registers a listener for every change the authority commits, a client's or a server write, in the batches it
     * pushes them in (a relay that serves the namespace onward); returns the function that removes it
     */
    onChanges: (listener: (changes: readonly RevisedChange[]) => void) => () => void;
    /** The changes after a revision, from the log; undefined when the log no longer reaches back to it */
    changesSince: (revision: number) => RevisedChange[] | undefined;
    /**
     * A server write: applied at once and pushed to every client with the next revision, which it returns. A write at or
     * below $.server is applied and saved only: it takes no revision and never reaches a client. Throws for a path that
     * is not a sync path or whose parent does not exist (unless createParents), and for a write to be saved while
     * `maxUnsaved` changes are held.
     */
    write: (write: ServerWrite) => number | undefined;
    /**
     * Server writes applied in order, as one push: the writes outside $.server reach every client in a single changes
     * message. Every path is checked first, so a write that is not a sync path, or one at or below $.server without a
     * serverKey, throws before anything is written, as it does while `maxUnsaved` changes are held. Returns the revision of each write (undefined under $.server)
     */
    writeAll: (writes: readonly ServerWrite[]) => (number | undefined)[];
    /** A copy of the value at a path of the current state, $.server included; undefined when there is none */
    get: (path: string) => JsonValue | undefined;
    /** Sends a named event to every welcomed client */
    emit: (name: string, value?: JsonValue) => void;
    revision: () => number;
    /** The client sessions connected now: an owner node lets go of an idle namespace only while it has none */
    sessions: () => number;
    /** How far the namespace is durable: every change up to this revision is saved, or ephemeral */
    durable: () => number;
    /** Resolves once the namespace is durable up to a revision, the current one by default */
    whenDurable: (revision?: number) => Promise<void>;
    /** Registers a listener for each advance of the durable watermark; returns the function that removes it */
    onDurable: (listener: (revision: number) => void) => () => void;
    /** Registers a listener for the authority's close (a relay serving it onward ends its subscriptions); returns the function that removes it */
    onClose: (listener: () => void) => () => void;
    /** A copy of the whole state, $.server included */
    state: () => { [key: string]: JsonValue };
    /** Resolves when every pending save is done */
    flush: () => Promise<void>;
    /** Undoes the newest change of the history, as a client's `undo` does; the revision it wrote, undefined when there was none */
    undo: (actor?: string) => number | undefined;
    /** Writes the newest undone change again, as a client's `redo` does; the revision it wrote, undefined when there was none */
    redo: (actor?: string) => number | undefined;
    /** Copies of the changes that can be undone, oldest first */
    history: () => HistoryEntry[];
    /**
     * The byte values at or below a path, or below `count` entries of the ordered map at it from `from`, with their
     * bytes, as a client's `read` gets them; empty without `AuthorityOptions.bytes`. Throws when bytes are missing
     */
    readBytes: (path: string, window?: { from?: string; count: number }) => Promise<ByteEntry[]>;
    /** Closes every connection */
    close: () => void;
}

interface Session {
    connection: AuthorityConnection;
    /** Answered with welcome; only welcomed sessions get changes */
    welcomed: boolean;
    clientId: string;
    /** The connection's wire: its path numbers both ways */
    wire: SyncWire;
    /** Its hello asked for requests only: no changes and no watermark */
    requestsOnly?: boolean;
    /** Who the connection is and the grant it presents, for `AuthorityOptions.access` */
    access?: Access;
    /** Takes the session's acks in place of its connection (`submit`, `order`) */
    answer?: (ack: Omit<AckMessage, "type">) => void;
    /** Its answer may come later (`order`): a change of a held namespace goes to the device */
    waits?: boolean;
    /** Every change is kept as a request (`order` with `asRequest`) */
    asRequest?: boolean;
}

const DAY_MS = 24 * 60 * 60 * 1000;

/** A path pattern of an authority's options or handlers (`$`, `$.presence.*`), read by @punyts/state's matcher */
const patternOf = (source: string): PathPattern => {
    const pattern = grantPattern(source);
    if (pattern === undefined) {
        throw new Error(`${source} is not a path pattern`);
    }
    return pattern;
};

interface RegisteredHandler {
    pattern: PathPattern;
    handler: ChangeHandler;
}

/** The parent of a "$."-prefixed path; "$" for a top-level path */
const parentOf = (path: string) => path === "$" ? "$" : path.slice(0, path.lastIndexOf("."));

const isComposite = (value: unknown) => typeof value === "object" && value !== null;

/** The category of the authority's reports: namespaces, revisions, paths, ids and counts, never values */
const CATEGORY = "state-sync.authority";

/** Milliseconds since a start, rounded to a tenth */
const elapsed = (start: number) => Math.round((performance.now() - start) * 10) / 10;

/** The name of a thrown error: its message may hold values, so it is never reported */
const errorName = (error: unknown) => (error instanceof Error ? error.name : typeof error);

/** The key of $.server in the state */
const SERVER_KEY = SERVER_PATH.slice(2);

/** The $.server value as the object of named values it must be, encrypted one by one */
const serverBranch = (value: JsonValue | undefined, namespace: string): { [name: string]: JsonValue } => {
    if (value === null || typeof value !== "object" || Array.isArray(value)) {
        throw new Error(`${SERVER_PATH} of ${namespace} must be an object of named values`);
    }
    return value;
};

/**
 * The authority of a namespace: it numbers each change it accepts with the next revision, acks it, pushes it to the
 * other clients and catches reconnecting clients up from its log or with a snapshot. Change handlers (server logic) can
 * apply, adjust or reject a change; without them a change is applied in arrival order, stale or not. $.server never
 * leaves the authority.
 * @param options
 */
export const createAuthority = async (options: AuthorityOptions): Promise<Authority> => {
    const { namespace, storage } = options;
    const logLength = Math.max(0, options.logLength ?? 1000);
    const createParents = options.createParents === true;
    const appliedLength = Math.max(logLength, options.appliedLength ?? 10_000);
    const limits: SyncLimits = { ...DEFAULT_SYNC_LIMITS, ...options.limits };
    const maxUnsaved = Math.max(1, options.maxUnsaved ?? 10_000);

    const { serverKey } = options;
    const loadStart = performance.now();
    const stored = await storage.load(namespace);
    const state = copyJson<{ [key: string]: JsonValue }>(stored?.state ?? options.initial ?? {});
    if (state[SERVER_KEY] !== undefined) {
        if (serverKey === undefined) {
            throw new Error(`The state of ${namespace} has ${SERVER_PATH}, but the authority has no serverKey`);
        }
        if (stored !== undefined) {
            state[SERVER_KEY] = decryptServerBranch(serverBranch(state[SERVER_KEY], namespace), serverKey, namespace);
        }
        else {
            serverBranch(state[SERVER_KEY], namespace);
        }
    }
    const bytes = options.bytes;
    if (bytes !== undefined) {
        await bytes.tier.load(bytes.owner);
        //byte values saved as text (a seed installed into storage) are taken as references as they load
        const external = mapByteValues(state, "$", (at, inner) => {
            //$.server stays in its encrypted branch
            if (at === SERVER_PATH || at.startsWith(`${SERVER_PATH}.`)) {
                return undefined;
            }
            const found = typeof inner === "string" ? bytesOfText(inner) : undefined;
            return found === undefined ? undefined : (bytes.tier.hold(bytes.owner, found.bytes, found.prefix) as unknown as JsonValue | undefined);
        });
        if (external !== state) {
            Object.assign(state, external);
        }
    }
    const store: Store<any> = createStore(state);
    let revision = stored?.revision ?? 0;
    const log: RevisedChange[] = (stored?.log ?? []).slice(-logLength);
    //insertion order is the order the ids were applied in
    const applied = new Map<string, number>((stored?.applied ?? []).map(({ id, revision }) => [id, revision]));
    const requests = new Map<string, StoredRequest>((stored?.requests ?? []).map((request) => [request.change.id, request]));
    //counts every change to what is saved, so a storage tells a save sent again from a new one
    let serial = stored === undefined ? 0 : serialOf(stored);
    const historyLength = Math.max(0, options.history ?? 0);
    const noHistory = [...(options.noHistory ?? []), ...(options.ephemeral ?? []), ...(options.secret ?? [])].map(patternOf);
    const keepsHistory = (path: string) => !noHistory.some((pattern) => patternCovers(pattern, path));
    //a stored history longer than the window (saved before a definition added @history, or under a longer one) is trimmed
    const history: HistoryEntry[] = historyLength === 0 ? [] : (stored?.history ?? []).filter((entry) => keepsHistory(entry.change.path)).slice(-historyLength);
    //the changes undone, newest last, which redo writes again; a new client change clears them
    let undone: HistoryEntry[] = [];
    const requestOptions = options.requests ?? {};
    const lifeMs = requestOptions.lifeMs ?? 7 * DAY_MS;
    const keepMs = requestOptions.keepMs ?? 30 * DAY_MS;
    const perRequester = requestOptions.perRequester ?? 50;
    const maxRequests = requestOptions.max ?? 1000;
    const now = requestOptions.now ?? Date.now;
    report(CATEGORY, "Loaded %s at revision %s from %s in %s ms, %s changes logged", [namespace, revision, stored === undefined ? "the initial state" : "storage", elapsed(loadStart), log.length]);

    const sessions = new Set<Session>();
    const handlers: RegisteredHandler[] = [];
    const emitHandlers = new Set<EmitHandler>();
    const appliedHandlers = new Set<AppliedHandler>();
    const changeListeners = new Set<(changes: readonly RevisedChange[]) => void>();

    let dirty = false;
    let saving: Promise<void> = Promise.resolve();
    let saveScheduled = false;
    let saveRunning = false;
    /** The changes to be saved that no landed save holds yet, and whether writes are refused for them */
    let unsaved = 0;
    let refusing = false;
    /** The device that holds the namespace's write token whole, when one does */
    let holding: AuthorityHold | undefined;
    /** The devices that hold parts of the namespace */
    const parts = new Set<AuthorityHold>();
    /** The hold a change at a path goes to: the whole one, or the part it touches */
    const holderOf = (path: string): AuthorityHold | undefined =>
        holding ?? [...parts].find((part) => part.patterns?.some((pattern) => mayTouch(pattern, pathSteps(path))) === true);
    /** Client changes sent to the device that holds the namespace and not answered yet: held like unsaved changes */
    let diverted = 0;
    const ephemeral = (options.ephemeral ?? []).map(patternOf);
    const isEphemeral = (path: string) => ephemeral.some((pattern) => patternCovers(pattern, path));
    const secret = (options.secret ?? []).map(patternOf);
    const isSecret = (path: string) => secret.some((pattern) => patternCovers(pattern, path));
    //everything up to it is saved or ephemeral; a loaded namespace is durable at the revision it was stored at
    let durableRevision = revision;
    const durableListeners = new Set<(revision: number) => void>();
    const closeListeners = new Set<() => void>();
    const durableWaiters: { revision: number; resolve: () => void }[] = [];

    /** Moves the watermark forward, tells the sessions and resolves the waits it passes */
    const markDurable = (to: number) => {
        if (to <= durableRevision) {
            return;
        }
        durableRevision = to;
        for (const session of sessions) {
            if (session.welcomed && session.requestsOnly !== true) {
                send(session, { type: "durable", revision: to });
            }
        }
        for (const listener of durableListeners) {
            listener(to);
        }
        for (let index = durableWaiters.length - 1; index >= 0; index--) {
            const waiter = durableWaiters[index] as (typeof durableWaiters)[number];
            if (waiter.revision <= to) {
                durableWaiters.splice(index, 1);
                waiter.resolve();
            }
        }
    };

    /** Removes the values at the paths an ephemeral pattern matches from a copy of the state */
    const stripEphemeral = (state: { [key: string]: JsonValue }) => {
        const strip = (node: JsonValue | undefined, segments: PathPattern["steps"]): void => {
            if (node === null || typeof node !== "object" || Array.isArray(node) || segments.length === 0) {
                return;
            }
            const [first, ...rest] = segments as [PathPattern["steps"][number], ...PathPattern["steps"]];
            for (const key of first.kind === "literal" ? [first.text] : Object.keys(node)) {
                if (rest.length === 0) {
                    delete node[key];
                }
                else {
                    strip(node[key], rest);
                }
            }
        };
        for (const pattern of ephemeral) {
            strip(state, pattern.steps);
        }
    };

    const storedNamespace = (): StoredNamespace => {
        const state = copyJson<{ [key: string]: JsonValue }>(store.get("$"));
        if (state[SERVER_KEY] !== undefined && serverKey !== undefined) {
            //$.server is only ever saved encrypted
            state[SERVER_KEY] = encryptServerBranch(serverBranch(state[SERVER_KEY], namespace), serverKey, namespace);
        }
        stripEphemeral(state);
        return {
            state,
            revision,
            log: copyJson<RevisedChange[]>(log.filter((logged) => logged.ephemeral !== true)),
            applied: [...applied].map(([id, revision]): AppliedChange => ({ id, revision })),
            serial,
            ...(requests.size === 0 ? {} : { requests: copyJson<StoredRequest[]>([...requests.values()]) }),
            ...(history.length === 0 ? {} : { history: copyJson<HistoryEntry[]>(history) })
        };
    };

    const save = async () => {
        //a held namespace is saved by its holder's node, in one batch with the others the token covers (heldSave)
        if (!dirty || holding !== undefined) {
            return;
        }
        dirty = false;
        saveRunning = true;
        const taking = unsaved;
        const stored = storedNamespace();
        const saveStart = performance.now();
        try {
            if (bytes !== undefined) {
            //a saved reference always has its bytes
            await bytes.tier.flush(bytes.owner);
        }
        await storage.save(namespace, stored);
            report(CATEGORY, "Saved %s at revision %s in %s ms", [namespace, stored.revision, elapsed(saveStart)]);
            unsaved -= taking;
            if (refusing && unsaved < maxUnsaved) {
                refusing = false;
                report(CATEGORY, "Accepting writes to %s again: %s changes are not saved yet", [namespace, unsaved]);
            }
            //nothing durable changed since this save took its copy: everything after it is ephemeral
            markDurable(dirty ? stored.revision : revision);
        }
        catch (error) {
            //tried again with the next change, or with the next refusal
            dirty = true;
            report(CATEGORY, "Could not save namespace %s at revision %s in %s ms: %s", [namespace, stored.revision, elapsed(saveStart), errorName(error)]);
        }
        finally {
            saveRunning = false;
        }
    };

    /** A change to be saved: counted, and saved after the save that runs */
    const scheduleSave = () => {
        dirty = true;
        unsaved++;
        serial++;
        queueSave();
    };

    /**
     * Whether a change to be saved must be refused because `maxUnsaved` changes are held. A refused change starts no
     * save, so a refusal tries a failed save again, unless one is running (a save held until the link is back)
     */
    const holdsTooMany = (): boolean => {
        if (unsaved + diverted < maxUnsaved) {
            return false;
        }
        if (!refusing) {
            refusing = true;
            report(CATEGORY, "Refusing writes to %s: %s changes are not saved yet, %s wait for the device that holds it", [namespace, unsaved, diverted]);
        }
        if (dirty && !saveRunning) {
            queueSave();
        }
        return true;
    };

    const queueSave = () => {
        if (saveScheduled) {
            return;
        }
        saveScheduled = true;
        queueMicrotask(() => {
            saveScheduled = false;
            //one save at a time; a save after the one running takes every change made meanwhile
            saving = saving.then(save);
        });
    };

    const send = (session: Session, message: SyncMessage) => {
        try {
            session.connection.send(session.wire.write(message));
        }
        catch (error) {
            report(CATEGORY, "Could not send a %s message in %s: %s", [message.type, namespace, errorName(error)]);
        }
    };

    const refuse = (session: Session, code: AuthorityErrorCode, message: string, close: boolean) => {
        send(session, { type: "error", code, message });
        if (close) {
            sessions.delete(session);
            session.connection.close();
        }
    };

    const onHello = (session: Session, hello: HelloMessage) => {
        if (hello.namespace !== namespace) {
            report(CATEGORY, "Refused a hello for %s on a connection to %s", [hello.namespace, namespace]);
            refuse(session, "wrong-namespace", `this connection syncs ${namespace}`, true);
            return;
        }
        const missing = revision - hello.revision;
        //a client at 0 has nothing; one ahead of the authority has a state the authority does not know
        const logged = hello.revision > 0 && missing >= 0 && missing <= log.length && missing <= limits.maxChanges;
        const durable = { durable: durableRevision };
        const changes = log.slice(log.length - missing);
        session.clientId = hello.clientId;
        session.requestsOnly = hello.requests === true;
        sweep();
        const context = options.access?.context();
        const asked = { requests: [...requests.values()].filter((request) => sees(session, request, context)).map((request) => syncRequest(request, session)) };
        if (session.requestsOnly) {
            send(session, { type: "welcome", namespace, revision, changes: [], ...asked });
            session.welcomed = true;
            report(CATEGORY, "Welcomed client %s to the requests of %s", [hello.clientId, namespace]);
            return;
        }
        send(session, logged
            ? { type: "welcome", namespace, revision, changes, ...durable, ...asked }
            : { type: "welcome", namespace, revision, snapshot: syncSnapshot(store), ...durable, ...asked });
        session.welcomed = true;
        report(CATEGORY, "Welcomed client %s to %s at revision %s with %s", [hello.clientId, namespace, revision, logged ? `${changes.length} changes since ${hello.revision}` : "a snapshot"]);
    };

    const ack = (session: Session, message: Omit<AckMessage, "type">) => {
        if (session.answer !== undefined) {
            session.answer(message);
            return;
        }
        send(session, { type: "ack", ...message });
    };

    /** Whether an access may decide a request at a path: the owner, or someone who may read (not cut) and write it */
    const mayDecide = (access: Access | undefined, path: string, context: GrantContext | undefined): boolean => {
        if (options.access === undefined || context === undefined) {
            return false;
        }
        const need = { address: options.access.address, path };
        const read = checkAccess(access, { ...need, right: "read" }, context);
        return read.ok && read.cut === undefined && checkAccess(access, { ...need, right: "write" }, context).ok;
    };

    const isMine = (session: Session, request: StoredRequest) => session.access !== undefined && session.access.subject === request.by;

    /** Whether a session is told of a request: a session of its requester, or of someone who may decide it while it is pending */
    const sees = (session: Session, request: StoredRequest, context: GrantContext | undefined): boolean =>
        isMine(session, request) || (request.status === "pending" && mayDecide(session.access, request.change.path, context));

    /** A request as a session is sent it */
    const syncRequest = (request: StoredRequest, session: Session): SyncRequest => {
        const { id, path, op, value, base } = request.change;
        return {
            id, path, op, ...(value === undefined ? {} : { value: copyJson(value) }), base,
            by: request.by, mine: isMine(session, request), at: request.at, until: request.until, status: request.status,
            ...(request.decidedAt === undefined ? {} : { decidedAt: request.decidedAt }),
            ...(request.code === undefined ? {} : { code: request.code }),
            ...(request.note === undefined ? {} : { note: request.note })
        };
    };

    /** Ends a pending request with a status, saves it and tells every session that sees it */
    const endRequest = (request: StoredRequest, status: Exclude<RequestStatus, "pending">, decided: Pick<StoredRequest, "decidedBy" | "code" | "note" | "revision"> = {}): DecisionOutcome => {
        const context = options.access?.context();
        //told to those who saw it pending: a decider who could decide it then
        const told = [...sessions].filter((session) => session.welcomed && sees(session, request, context));
        Object.assign(request, { status, decidedAt: now() }, decided);
        scheduleSave();
        report(CATEGORY, "Request %s in %s ended %s", [request.change.id, namespace, status]);
        for (const session of told) {
            send(session, {
                type: "decided", id: request.change.id, status, decidedAt: request.decidedAt as number,
                ...(request.code === undefined ? {} : { code: request.code }),
                ...(request.note === undefined ? {} : { note: request.note })
            });
        }
        return { ok: true, status };
    };

    /**
     * Ends the pending requests whose time ran out or whose permission was revoked, and drops the decided ones kept
     * long enough
     */
    const sweep = () => {
        if (requests.size === 0) {
            return;
        }
        const at = now();
        const context = options.access?.context();
        for (const request of [...requests.values()]) {
            if (request.status === "pending") {
                if (request.chain.some((entry) => context?.revoked?.(entry) === true)) {
                    endRequest(request, "revoked");
                }
                else if (request.until <= at) {
                    endRequest(request, "expired");
                }
            }
            else if ((request.decidedAt ?? request.at) + keepMs <= at) {
                requests.delete(request.change.id);
                scheduleSave();
            }
        }
    };

    /** Keeps a change from someone who may only request it as a pending request, and tells who sees it */
    const makeRequest = (session: Session, received: Change, allowed: Pick<AccessAllowed, "chain" | "lasts" | "requestMs">) => {
        const by = session.access?.subject ?? session.clientId;
        const pending = [...requests.values()].filter((request) => request.status === "pending");
        if (pending.length >= maxRequests || pending.filter((request) => request.by === by).length >= perRequester) {
            rejected(session, received, "too many requests");
            ack(session, { id: received.id, result: "rejected", reason: `${namespace} holds too many requests`, code: "unsaved" });
            return;
        }
        const at = now();
        const actor = actorOf(session.access);
        const request: StoredRequest = { change: copyJson<Change>(received), clientId: session.clientId, by, ...(actor === undefined ? {} : { actor }), chain: [...allowed.chain], at, until: Math.min(at + (allowed.requestMs ?? lifeMs), allowed.lasts), status: "pending" };
        requests.set(received.id, request);
        scheduleSave();
        if (isReported(CATEGORY)) {
            report(CATEGORY, "Client %s requested a %s at %s in %s", [session.clientId, received.op, received.path, namespace]);
        }
        ack(session, { id: received.id, result: "requested" });
        const context = options.access?.context();
        for (const other of sessions) {
            if (other.welcomed && sees(other, request, context)) {
                send(other, { type: "requested", request: syncRequest(request, other) });
            }
        }
    };

    /** Approves, rejects or withdraws a pending request as an access */
    const decide = (decision: RequestDecision, access: Access | undefined): DecisionOutcome => {
        sweep();
        const request = requests.get(decision.id);
        if (request === undefined || request.status !== "pending") {
            return { ok: false, code: "no-request", reason: `${namespace} has no pending request ${decision.id}` };
        }
        if (decision.action === "withdraw") {
            return access?.subject === request.by
                ? endRequest(request, "withdrawn")
                : { ok: false, code: "not-allowed", reason: "only its requester withdraws a request" };
        }
        const context = options.access?.context();
        if (access === undefined || !mayDecide(access, request.change.path, context)) {
            return { ok: false, code: "not-allowed", reason: `deciding a request at ${request.change.path} needs read and write` };
        }
        if (decision.action === "reject") {
            return endRequest(request, "rejected", { decidedBy: access.subject, ...(decision.note === undefined ? {} : { note: decision.note }) });
        }
        if (holderOf(request.change.path) !== undefined) {
            return { ok: false, code: "held", reason: `${request.change.path} of ${namespace} is held by a device: approve the request once its token ends` };
        }
        if (!isEphemeral(request.change.path) && holdsTooMany()) {
            return { ok: false, code: "unsaved", reason: `${namespace} holds ${unsaved} changes that are not saved yet` };
        }
        const outcome = runHandlers(request.clientId, request.change, { by: request.by, at: request.at, approvedBy: access.subject }, store, { subject: request.by, ...(request.actor === undefined ? {} : { actor: request.actor }) });
        if ("reason" in outcome) {
            return endRequest(request, "rejected", { decidedBy: access.subject, code: "logic" });
        }
        const { change } = outcome;
        if (missingParent(change) !== undefined) {
            return endRequest(request, "rejected", { decidedBy: access.subject, code: "invalid" });
        }
        //pushed to every session, the requester's too: the change arrives as any change does
        const revised = commit(change, undefined, undefined, request.actor);
        rememberApplied(change.id, revised.revision);
        const ended = endRequest(request, "approved", { decidedBy: access.subject, revision: revised.revision });
        runApplied(revised, request.clientId);
        return ended;
    };

    const rememberApplied = (id: string, at: number) => {
        applied.set(id, at);
        if (applied.size > appliedLength) {
            applied.delete(applied.keys().next().value!);
        }
    };

    const runApplied = (revised: RevisedChange, clientId: string) => {
        for (const handler of [...appliedHandlers]) {
            try {
                handler(copyJson(revised), clientId);
            } catch (error) {
                report(CATEGORY, "Server logic after a change of %s failed: %s", [namespace, errorName(error)]);
            }
        }
    };

    /** Why the change cannot be applied to the store, or undefined when it can */
    const missingParent = (change: Pick<Change, "path" | "op">): string | undefined => {
        const parent = parentOf(change.path);
        return change.op !== "delete" && !createParents && parent !== "$" && !isComposite(store.get(parent))
            ? `${parent} does not exist`
            : undefined;
    };

    /**
     * Applies and logs a change as by `actor` (an actor the change carries is dropped); pushes it to every welcomed
     * session but the writer unless `batch` collects it for one push
     */
    const commit = (change: Change, writer?: Session, batch?: RevisedChange[], actor?: string): RevisedChange => {
        applyChange(store, change);
        revision++;
        const passing = isEphemeral(change.path);
        const { actor: _given, ...plain } = copyJson<ActedChange>(change);
        const acted: ActedChange = actor === undefined ? plain : { ...plain, actor };
        const revised: RevisedChange = passing ? { ...acted, revision, ephemeral: true } : { ...acted, revision };
        log.push(revised);
        if (log.length > logLength) {
            log.splice(0, log.length - logLength);
        }
        //an ephemeral change is never saved, so it writes nothing and never holds up the watermark
        if (!passing) {
            scheduleSave();
        }
        if (batch !== undefined) {
            batch.push(revised);
        } else {
            push([revised], writer);
        }
        return revised;
    };

    const push = (changes: RevisedChange[], writer?: Session) => {
        if (changes.length === 0) {
            return;
        }
        for (const listener of changeListeners) {
            listener(copyJson<RevisedChange[]>(changes));
        }
        for (const other of sessions) {
            if (other !== writer && other.welcomed && other.requestsOnly !== true) {
                send(other, { type: "changes", changes });
            }
        }
    };

    /** Checks a server write before anything is written; throws with the reason */
    const checkWrite = (write: ServerWrite) => {
        if (holderOf(write.path) !== undefined) {
            throw new Error(`${write.path} of ${namespace} is held by a device: it orders every change there until its token ends`);
        }
        if (!isChangePath(write.path, write.op)) {
            throw new Error(`${write.path} is not a sync path`);
        }
        if (isAtOrBelow(write.path, SERVER_PATH) && serverKey === undefined) {
            throw new Error(`${SERVER_PATH} needs a serverKey, so it is never stored in plaintext`);
        }
    };

    /** Throws when the writes hold a change to be saved and `maxUnsaved` changes are held; a batch is let in or refused whole */
    const checkHeld = (writes: readonly ServerWrite[]) => {
        const saved = writes.some((write) => isAtOrBelow(write.path, SERVER_PATH) || !isEphemeral(write.path));
        if (saved && holdsTooMany()) {
            throw new Error(`${namespace} holds ${unsaved} changes that are not saved yet`);
        }
    };

    /** One server write; a write outside $.server is committed into `batch` or pushed at once */
    const serverWrite = (write: ServerWrite, batch?: RevisedChange[]): number | undefined => {
        checkWrite(write);
        const missing = missingParent(write);
        if (missing !== undefined) {
            throw new Error(missing);
        }
        if (isAtOrBelow(write.path, SERVER_PATH)) {
            if (write.path === SERVER_PATH && write.op !== "delete") {
                serverBranch(write.value, namespace);
            }
            //server-only: no revision, so clients never see a gap
            applyChange(store, write.value === undefined ? { path: write.path, op: write.op } : { path: write.path, op: write.op, value: write.value });
            scheduleSave();
            return undefined;
        }
        const external = externalValue(write.path, write.value === undefined ? undefined : copyJson(write.value), true);
        if ("reason" in external) {
            throw new Error(external.reason);
        }
        const change: Change = external.value === undefined
            ? { id: globalThis.crypto.randomUUID(), path: write.path, op: write.op, base: revision }
            : { id: globalThis.crypto.randomUUID(), path: write.path, op: write.op, value: external.value, base: revision };
        const at = commit(change, undefined, batch, write.actor).revision;
        if (isReported(CATEGORY)) {
            report(CATEGORY, "Server wrote %s %s in %s at revision %s", [change.op, change.path, namespace, at]);
        }
        return at;
    };

    /** Runs the handlers that touch the change in registration order: the change as adjusted, or the first rejection */
    const runHandlers = (clientId: string, received: Change, request?: ChangeContext["request"], read: Store<any> = store, by?: ChangeContext["by"]): { change: Change; adjusted: boolean } | { reason: string } => {
        let change = received;
        let adjusted = false;
        const since = log.filter((logged) => logged.revision > received.base);
        const stale = received.base < revision - log.length ||
            since.some((logged) => isAtOrBelow(logged.path, received.path) || isAtOrBelow(received.path, logged.path));
        for (const { pattern, handler } of [...handlers]) {
            if (!mayTouch(pattern, pathSteps(received.path))) {
                continue;
            }
            let verdict: ChangeVerdict;
            try {
                verdict = handler({
                    change: copyJson<Change>(change),
                    clientId,
                    get: (path) => copyJson(read.get(path)),
                    stale,
                    since: copyJson<RevisedChange[]>(since),
                    ...(request === undefined ? {} : { request: { ...request } }),
                    ...(by === undefined ? {} : { by: { ...by } })
                });
            }
            catch (error) {
                report(CATEGORY, "A change handler for %s in %s failed: %s", [pattern, namespace, errorName(error)]);
                return { reason: "server logic failed" };
            }
            if (verdict?.result === "reject") {
                return { reason: verdict.reason };
            }
            if (verdict?.result === "adjust") {
                change = { ...change, op: "set", value: copyJson(verdict.value) };
                adjusted = true;
            }
        }
        return { change, adjusted };
    };

    /** Reports a rejected client change by its path and the kind of refusal; a reason may come from server logic, so it is left out */
    /** Client changes rejected so far: a change whose bytes were held and then refused lets them go */
    let refusals = 0;
    const rejected = (session: Session, received: Change, by: string) => {
        refusals++;
        if (isReported(CATEGORY)) {
            report(CATEGORY, "Rejected the change of client %s at %s in %s: %s", [session.clientId, received.path, namespace, by]);
        }
    };

    /**
     * Where this namespace refers to each hash: its state, log, history, undone changes and pending requests, by the
     * path that holds the reference (a logged change's own path). Built again once the revision moved
     */
    let referenced: { revision: number; at: Map<string, Set<string>> } | undefined;
    const referencesHere = (): Map<string, Set<string>> => {
        if (referenced !== undefined && referenced.revision === revision) {
            return referenced.at;
        }
        const at = new Map<string, Set<string>>();
        const add = (found: { path: string; ref: ByteRef }[], where?: string) => {
            for (const { path, ref } of found) {
                const hash = hashOfRef(ref);
                let paths = at.get(hash);
                if (paths === undefined) {
                    paths = new Set();
                    at.set(hash, paths);
                }
                paths.add(where ?? path);
            }
        };
        add(byteRefsIn(store.get("$") as JsonValue | undefined, "$"));
        for (const logged of log) add(byteRefsIn(logged.value, logged.path), logged.path);
        for (const entry of [...history, ...undone]) {
            add(byteRefsIn(entry.change.value, entry.change.path), entry.change.path);
            add(byteRefsIn(entry.before, entry.change.path), entry.change.path);
        }
        for (const request of requests.values()) add(byteRefsIn(request.change.value, request.change.path), request.change.path);
        referenced = { revision, at };
        return at;
    };

    /** The record a path is in, or the path itself: what a read of it is granted at */
    const recordAt = (path: string): string => recordOfBytePath(path) ?? recordRootAbove(path, (at) => store.get(at)) ?? path;

    /**
     * Whether a client may write a reference to a hash: this namespace refers to it at a path the session may read (the
     * reader saw it there; a grant cut or `$.server` hides it). A client never names bytes it has not been sent, and
     * never another owner's
     */
    const mayRefer = (hash: string, size: number, session: Session | undefined): boolean => {
        if (bytes === undefined || !bytes.tier.knows(bytes.owner, hash) || bytes.tier.sizeOf(bytes.owner, hash) !== size) {
            return false;
        }
        const paths = referencesHere().get(hash);
        if (paths === undefined) {
            return false;
        }
        if (session === undefined || options.access === undefined) {
            return true;
        }
        const context = options.access.context();
        for (const path of paths) {
            if (isAtOrBelow(path, SERVER_PATH)) {
                continue;
            }
            //a record is granted whole: the reference is read at its record's root
            const access = checkAccess(session.access, { address: options.access.address, path: recordAt(path), right: "read" }, context);
            if (access.ok && access.cut === undefined) {
                return true;
            }
        }
        return false;
    };

    /**
     * A value with its byte values as references: the bytes held in the tier. A reference a client sends must name bytes
     * the namespace already refers to where the client may read them (`trusted` writers, the node's own, are not
     * checked)
     */
    const externalValue = (path: string, value: JsonValue | undefined, trusted: boolean, session?: Session): { value: JsonValue | undefined } | { reason: string } => {
        if (bytes === undefined || value === undefined) {
            return { value };
        }
        let reason: string | undefined;
        let held = false;
        const mapped = mapByteValues(value, path, (at, inner) => {
            if (at === SERVER_PATH || at.startsWith(`${SERVER_PATH}.`)) {
                return undefined;
            }
            if (typeof inner === "string") {
                const found = bytesOfText(inner);
                if (found === undefined) {
                    //text at a byte path too large to be a byte value is refused, not kept inline
                    if (inner.length > MAX_BYTE_TEXT) {
                        reason ??= `the value at ${at} is over ${MAX_BYTE_VALUE} bytes`;
                    }
                    return undefined;
                }
                const ref = bytes.tier.hold(bytes.owner, found.bytes, found.prefix);
                held ||= ref !== undefined;
                if (ref === undefined) {
                    reason ??= `the bytes at ${at} take ${namespace} past its owner's quota`;
                    return undefined;
                }
                return ref as unknown as JsonValue;
            }
            if (!trusted && !mayRefer(hashOfRef(inner), inner.size, session)) {
                reason ??= `${at} names bytes ${namespace} does not hold`;
            }
            return undefined;
        });
        if (reason === undefined) {
            reason = recordTooLarge(path, mapped);
        }
        if (reason !== undefined && held) {
            //bytes held for a refused write leave memory now: stored, they wait for the collection like any unreferenced bytes
            void bytes.tier.flush(bytes.owner).catch(() => undefined);
        }
        return reason === undefined ? { value: mapped } : { reason };
    };

    /**
     * Lets the bytes a refused change held leave memory now: stored, they wait for the collection like any unreferenced
     * bytes, instead of staying in the hot tier until the next save
     */
    const releaseRefused = (change: Change): void => {
        if (bytes !== undefined && byteRefsIn(change.value as JsonValue | undefined, change.path).length > 0) {
            void bytes.tier.flush(bytes.owner).catch(() => undefined);
        }
    };

    /**
     * Why a write takes a record past `MAX_RECORD_BYTES`: the bytes of each record a segment of the value lands in, what
     * stays of the record outside the path and what the value brings. Undefined when every record fits
     */
    const recordTooLarge = (path: string, value: JsonValue | undefined): string | undefined => {
        const written = byteRefsIn(value, path);
        const records = new Set(written.map((found) => recordOfSegment(found.path)).filter((record): record is string => record !== undefined));
        for (const record of records) {
            const kept = byteRefsIn(store.get(record) as JsonValue | undefined, record).filter((found) => !isAtOrBelow(found.path, path));
            const total = [...kept, ...written.filter((found) => isAtOrBelow(found.path, record))].reduce((sum, found) => sum + found.ref.size, 0);
            if (total > MAX_RECORD_BYTES) {
                return `the record at ${record} is over ${MAX_RECORD_BYTES} bytes`;
            }
        }
        return undefined;
    };

    /** A change with its byte values as references, or why it cannot be taken */
    const externalChange = <T extends Change>(change: T, trusted: boolean, session?: Session): T | { reason: string } => {
        if (bytes === undefined || change.value === undefined) {
            return change;
        }
        const external = externalValue(change.path, change.value, trusted, session);
        return "reason" in external ? external : { ...change, value: external.value as JsonValue };
    };

    /** The byte references a read covers: at or below a path, or below a window of the ordered map at it */
    const refsOf = (path: string, from: string | undefined, count: number | undefined): { path: string; ref: ByteRef }[] => {
        const value = store.get(path) as JsonValue | undefined;
        if (count === undefined) {
            return byteRefsIn(value, path);
        }
        const keys = windowKeys(value, from, count);
        return keys.flatMap((key) => byteRefsIn((value as { [key: string]: JsonValue })[key], `${path}.${key}`));
    };

    /** Most bytes one `bytes` message carries: room for a 2 MiB value with the rest of the message */
    const readBudget = Math.max(64 * 1024, limits.maxMessageSize - 512 * 1024);

    /** The bytes of references, from the tier; throws when bytes are missing */
    const bytesOf = async (refs: readonly { path: string; ref: ByteRef }[], each: (entry: ByteEntry) => void) => {
        if (bytes === undefined) {
            return;
        }
        for (const { path, ref } of refs) {
            const found = await bytes.tier.read(bytes.owner, hashOfRef(ref));
            if (found === undefined) {
                throw new Error(`the bytes at ${path} are missing`);
            }
            each(ref.prefix === undefined ? { path, bytes: found } : { path, bytes: found, prefix: ref.prefix });
        }
    };

    /** A client's read: the bytes in messages of at most `readBudget`, the last one done, and the next window read ahead */
    const onRead = async (session: Session, message: ReadMessage) => {
        const answer = (values: ByteEntry[], done: boolean, error?: string) =>
            send(session, { type: "bytes", rid: message.rid, values, done, ...(error === undefined ? {} : { error }) });
        const access = options.access === undefined ? undefined : checkAccess(session.access, { address: options.access.address, path: recordRootAbove(message.path, (at) => store.get(at)) ?? message.path, right: "read" }, options.access.context());
        //a grant cut below the path, and $.server, read nothing
        if ((access !== undefined && (!access.ok || access.cut !== undefined)) || message.path === SERVER_PATH || message.path.startsWith(`${SERVER_PATH}.`)) {
            answer([], true, "access");
            return;
        }
        const refs = refsOf(message.path, message.from, message.count);
        let batch: ByteEntry[] = [];
        let size = 0;
        try {
            await bytesOf(refs, (entry) => {
                if (batch.length > 0 && size + entry.bytes.byteLength > readBudget) {
                    answer(batch, false);
                    batch = [];
                    size = 0;
                }
                batch.push(entry);
                size += entry.bytes.byteLength;
            });
        }
        catch {
            report(CATEGORY, "A read of %s in %s found bytes missing", [message.path, namespace]);
            answer(batch, true, "missing");
            return;
        }
        answer(batch, true);
        if (bytes !== undefined && message.count !== undefined) {
            //the hot tier reads ahead of each reader: the window after this one
            const map = store.get(message.path) as { [key: string]: JsonValue } | undefined;
            const keys = windowKeys(map, message.from, message.count * 2).slice(message.count);
            const ahead = keys.flatMap((key) => byteRefsIn(map?.[key], `${message.path}.${key}`)).map(({ ref }) => hashOfRef(ref));
            bytes.tier.readAhead(bytes.owner, ahead);
        }
    };

    const onChange = (session: Session, received: Change) => {
        const known = applied.get(received.id);
        if (known !== undefined) {
            if (isReported(CATEGORY)) {
                report(CATEGORY, "Acked change %s again in %s: applied at revision %s", [received.id, namespace, known]);
            }
            ack(session, { id: received.id, result: "applied", revision: known });
            return;
        }
        const asked = requests.get(received.id);
        if (asked !== undefined) {
            //a request sent again: the same answer as the first time, or the decision since
            if (asked.status === "pending") {
                ack(session, { id: received.id, result: "requested" });
            }
            else if (asked.status === "approved" && asked.revision !== undefined) {
                ack(session, { id: received.id, result: "applied", revision: asked.revision });
            }
            else {
                ack(session, { id: received.id, result: "rejected", reason: `the request was ${asked.status}`, code: asked.code ?? "access" });
            }
            return;
        }
        if (isAtOrBelow(received.path, SERVER_PATH)) {
            rejected(session, received, "server-only");
            ack(session, { id: received.id, result: "rejected", reason: `${SERVER_PATH} is server-only`, code: "invalid" });
            return;
        }
        //inside a record a client sets metadata, repaints blocks and appends to a live record; anything else replaces it
        const recordProblem = bytes === undefined ? undefined : recordWriteProblem(received.path, received.value, (at) => store.get(at));
        if (recordProblem !== undefined) {
            rejected(session, received, "record");
            ack(session, { id: received.id, result: "rejected", reason: recordProblem, code: "invalid" });
            return;
        }
        const external = externalChange(received, false, session);
        if ("reason" in external) {
            rejected(session, received, "byte values");
            ack(session, { id: received.id, result: "rejected", reason: external.reason, code: "invalid" });
            return;
        }
        const before = refusals;
        onExternalChange(session, external);
        if (refusals > before) {
            releaseRefused(external);
        }
    };

    /** Who a session's changes are by, as change handlers are told */
    const byOf = (access: Access | undefined): ChangeContext["by"] => (access === undefined ? undefined : { subject: access.subject, ...(actorOf(access) === undefined ? {} : { actor: actorOf(access) }) });

    /** The value at a change's path now and once the change is applied, for `checkChange` */
    const valuesOf = (change: Pick<Change, "path" | "op" | "value">): { before: unknown; after: unknown } => {
        const before = store.get(change.path) as unknown;
        const scratch = createStore<any>({});
        if (before !== undefined) {
            scratch.set("$.v", copyJson<any>(before));
        }
        applyChange(scratch, { path: "$.v", op: change.op, ...(change.value === undefined ? {} : { value: change.value }) });
        return { before, after: scratch.get("$.v") as unknown };
    };

    /** A client change whose byte values are references */
    const onExternalChange = (session: Session, received: Change) => {
        if (!isEphemeral(received.path) && holdsTooMany()) {
            rejected(session, received, "too many unsaved changes");
            ack(session, { id: received.id, result: "rejected", reason: `${namespace} holds ${unsaved} changes that are not saved yet`, code: "unsaved" });
            return;
        }
        if (session.asRequest === true) {
            //a change a device applied after its token was fenced: a request, never a write
            const checked = options.access === undefined ? undefined : checkChange(session.access, { address: options.access.address, path: received.path, values: () => valuesOf(received), ...(options.access.addAt === undefined ? {} : { addAt: options.access.addAt }) }, options.access.context());
            if (checked !== undefined && !checked.ok) {
                rejected(session, received, "no write or request access");
                ack(session, { id: received.id, result: "rejected", reason: checked.reason, code: "access" });
                return;
            }
            const asks = checked?.allowed;
            if (isSecret(received.path)) {
                rejected(session, received, "secret");
                ack(session, { id: received.id, result: "rejected", reason: `${received.path} is secret: it is never kept as a request`, code: "invalid" });
                return;
            }
            makeRequest(session, received, asks ?? { chain: [], lasts: Number.POSITIVE_INFINITY });
            return;
        }
        if (options.access !== undefined) {
            //written where a write covers what the change alters; without write, a session that may request it asks
            const allowed = checkChange(session.access, { address: options.access.address, path: received.path, values: () => valuesOf(received), ...(options.access.addAt === undefined ? {} : { addAt: options.access.addAt }) }, options.access.context());
            if (allowed.ok && allowed.right === "request" && !isSecret(received.path)) {
                makeRequest(session, received, allowed.allowed);
                return;
            }
            if (!allowed.ok || allowed.right === "request") {
                rejected(session, received, "no write access");
                ack(session, { id: received.id, result: "rejected", reason: allowed.ok ? `${received.path} is secret: it is never kept as a request` : allowed.reason, code: "access" });
                return;
            }
        }
        const holder = isSecret(received.path) ? undefined : holderOf(received.path);
        if (holder !== undefined) {
            //the device that holds the token orders it; the answer comes when it did
            if (session.waits !== true && session.answer !== undefined) {
                rejected(session, received, "held by a device");
                ack(session, { id: received.id, result: "rejected", reason: `${namespace} is held by a device`, code: "unavailable" });
                return;
            }
            //the server logic's gates run here, on the node, before the device orders the change
            const gated = runHandlers(session.clientId, received, undefined, store, byOf(session.access));
            if ("reason" in gated) {
                rejected(session, received, "server logic");
                ack(session, { id: received.id, result: "rejected", reason: gated.reason, code: "logic" });
                return;
            }
            const from = { clientId: session.clientId, ...(session.access === undefined ? {} : { access: session.access }) };
            const settle = (answer: Omit<AckMessage, "type">) => {
                diverted--;
                if (answer.result === "rejected") {
                    releaseRefused(gated.change);
                }
                if (refusing && unsaved + diverted < maxUnsaved) {
                    refusing = false;
                }
                ack(session, gated.adjusted && answer.result === "applied" ? { ...answer, result: "adjusted", value: copyJson(gated.change.value) } : answer);
            };
            diverted++;
            holder.divert(copyJson<Change>(gated.change), from).then(settle, (error: unknown) =>
                settle({ id: received.id, result: "rejected", reason: `the device did not order it: ${errorName(error)}`, code: "unavailable" })
            );
            return;
        }
        const outcome = runHandlers(session.clientId, received, undefined, store, byOf(session.access));
        if ("reason" in outcome) {
            rejected(session, received, "server logic");
            ack(session, { id: received.id, result: "rejected", reason: outcome.reason, code: "logic" });
            return;
        }
        const { change, adjusted } = outcome;
        if (isSecret(change.path)) {
            //for server logic only: nothing of it is kept, so the next revision is not taken
            if (isReported(CATEGORY)) {
                report(CATEGORY, "Passed the secret %s of client %s at %s in %s to server logic", [change.op, session.clientId, change.path, namespace]);
            }
            ack(session, { id: change.id, result: "passed" });
            runApplied({ ...copyJson<Change>(change), revision }, session.clientId);
            return;
        }
        //checked after the handlers: an adjust turns a delete into a set
        const missing = missingParent(change);
        if (missing !== undefined) {
            rejected(session, received, "missing parent");
            ack(session, { id: received.id, result: "rejected", reason: missing, code: "invalid" });
            return;
        }
        //a change kept out of history (ephemeral, secret, `@history: "none"`) leaves the undone changes as they are
        const kept = historyLength > 0 && keepsHistory(change.path);
        const before = kept ? (store.get(change.path) as JsonValue | undefined) : undefined;
        const beforeCopy = before === undefined ? undefined : copyJson<JsonValue>(before);
        const revised = commit(change, session, undefined, actorOf(session.access));
        const at = revised.revision;
        if (kept) {
            remember({ change: copyJson<RevisedChange>(revised), existed: beforeCopy !== undefined, ...(beforeCopy === undefined ? {} : { before: beforeCopy }) });
        }
        if (isReported(CATEGORY)) {
            report(CATEGORY, "%s the %s of client %s at %s in %s at revision %s", [adjusted ? "Adjusted" : "Applied", change.op, session.clientId, change.path, namespace, at]);
        }
        rememberApplied(change.id, at);
        ack(session, adjusted
            ? { id: change.id, result: "adjusted", revision: at, value: copyJson(change.value) }
            : { id: change.id, result: "applied", revision: at });
        runApplied(revised, session.clientId);
    };

    /** Adds a client change to the history, which clears what was undone */
    const remember = (entry: HistoryEntry) => {
        history.push(entry);
        if (history.length > historyLength) {
            history.splice(0, history.length - historyLength);
        }
        undone = [];
    };

    /** Puts a value back at a path, or removes it, as a server write: no server logic runs for it */
    const rewrite = (path: string, existed: boolean, value: JsonValue | undefined, actor: string | undefined): number | undefined => {
        if (!existed && store.get(path) === undefined) {
            return undefined;
        }
        const by = actor === undefined ? {} : { actor };
        return serverWrite(existed ? { path, op: "set", value: copyJson<JsonValue>(value as JsonValue), ...by } : { path, op: "delete", ...by });
    };

    /** Moves the newest entry of one stack to the other, writing what its path held before; the revision written */
    const travel = (from: HistoryEntry[], to: HistoryEntry[], verb: string, actor: string | undefined): number | undefined => {
        const newest = from[from.length - 1];
        if (newest !== undefined && holderOf(newest.change.path) !== undefined) {
            return undefined;
        }
        const entry = from.pop();
        if (entry === undefined) {
            return undefined;
        }
        const now = store.get(entry.change.path) as JsonValue | undefined;
        const at = rewrite(entry.change.path, entry.existed, entry.before, actor);
        to.push({ change: entry.change, existed: now !== undefined, ...(now === undefined ? {} : { before: copyJson<JsonValue>(now) }) });
        dirty = true;
        scheduleSave();
        report(CATEGORY, "%s the %s at %s in %s", [verb, entry.change.op, entry.change.path, namespace]);
        return at;
    };

    const undo = (actor?: string) => travel(history, undone, "Undid", actor);
    const redo = (actor?: string) => travel(undone, history, "Redid", actor);

    const onEmit = (session: Session, name: string, value: JsonValue | undefined) => {
        for (const handler of [...emitHandlers]) {
            try {
                handler(name, copyJson(value), session.clientId);
            }
            catch (error) {
                report(CATEGORY, "An emit handler for %s in %s failed: %s", [name, namespace, errorName(error)]);
            }
        }
    };

    const receive = (session: Session, data: string | Uint8Array) => {
        if (!sessions.has(session)) {
            return;
        }
        const parsed = session.wire.read(data);
        if (!parsed.ok) {
            report(CATEGORY, "Refused a message from client %s of %s: %s", [session.clientId, namespace, parsed.error.code]);
            send(session, parsed.error);
            return;
        }
        const message = parsed.message;
        switch (message.type) {
            case "hello":
                onHello(session, message);
                return;
            case "change":
                if (!session.welcomed) {
                    refuse(session, "no-hello", "send hello first", false);
                    return;
                }
                onChange(session, message.change);
                return;
            case "emit":
                if (!session.welcomed) {
                    refuse(session, "no-hello", "send hello first", false);
                    return;
                }
                onEmit(session, message.name, message.value);
                return;
            case "approve":
            case "reject":
            case "withdraw": {
                if (!session.welcomed) {
                    refuse(session, "no-hello", "send hello first", false);
                    return;
                }
                const outcome = decide({ id: message.id, action: message.type, ...(message.type === "reject" && message.note !== undefined ? { note: message.note } : {}) }, session.access);
                if (!outcome.ok) {
                    report(CATEGORY, "Refused to %s request %s in %s for client %s: %s", [message.type, message.id, namespace, session.clientId, outcome.code]);
                    send(session, { type: "error", code: outcome.code, message: outcome.reason });
                }
                return;
            }
            case "undo":
            case "redo": {
                if (!session.welcomed) {
                    refuse(session, "no-hello", "send hello first", false);
                    return;
                }
                if (options.access !== undefined && !checkAccess(session.access, { address: options.access.address, path: "$", right: "write" }, options.access.context()).ok) {
                    send(session, { type: "error", code: "not-allowed", message: `only someone who may write the whole namespace may ${message.type}` });
                    return;
                }
                if (message.type === "undo") {
                    undo(actorOf(session.access));
                }
                else {
                    redo(actorOf(session.access));
                }
                return;
            }
            case "read":
                if (!session.welcomed) {
                    refuse(session, "no-hello", "send hello first", false);
                    return;
                }
                void onRead(session, message);
                return;
            case "error":
                report(CATEGORY, "A client of %s sent the error %s", [namespace, message.code]);
                return;
            default:
                report(CATEGORY, "Ignoring a %s message from a client of %s", [message.type, namespace]);
        }
    };

    sweep();
    const sweeping = options.access === undefined ? undefined : setInterval(sweep, Math.max(10, requestOptions.sweepMs ?? 60_000));
    (sweeping as { unref?: () => void } | undefined)?.unref?.();

    /** Why changes a device ordered cannot be accepted, tried in order on a copy of the state; undefined when they can */
    const checkAccepted = (changes: readonly RevisedChange[], gated?: ReadonlySet<string>): string | undefined => {
        const trial: Store<any> = createStore(copyJson(store.get("$")));
        let expect = revision;
        for (const change of changes) {
            if (typeof change?.revision !== "number" || change.revision <= revision) {
                continue;
            }
            if (change.revision !== expect + 1) {
                return `a change at revision ${change.revision} of ${namespace} does not follow revision ${expect}`;
            }
            expect = change.revision;
            const { revision: _revision, ephemeral: _ephemeral, actor: _actor, ...plain } = change;
            const parsed = parseMessage({ type: "change", change: plain }, limits);
            if (!parsed.ok) {
                return `a change at revision ${change.revision} of ${namespace} is not valid: ${parsed.error.message}`;
            }
            if (!isChangePath(change.path, change.op) || isAtOrBelow(change.path, SERVER_PATH) || isSecret(change.path)) {
                return `a device may not write ${change.path} of ${namespace}`;
            }
            const parent = parentOf(change.path);
            if (change.op !== "delete" && !createParents && parent !== "$" && !isComposite(trial.get(parent))) {
                return `${parent} of ${namespace} does not exist`;
            }
            if (gated?.has(change.id) !== true) {
                const gate = runHandlers(`token`, plain as Change, undefined, trial);
                if ("reason" in gate) {
                    return `server logic refused the change of ${change.path} of ${namespace}`;
                }
                if (gate.adjusted) {
                    return `server logic would change the value at ${change.path} of ${namespace}`;
                }
            }
            try {
                applyChange(trial, change);
            }
            catch (error) {
                return `the change of ${change.path} of ${namespace} cannot be applied: ${errorName(error)}`;
            }
        }
        return undefined;
    };

    /** Why changes a device holding a part ordered cannot be folded in, tried in order on a copy of the state */
    const checkFolded = (hold: AuthorityHold, changes: readonly ActedChange[], gated?: ReadonlySet<string>): string | undefined => {
        const trial: Store<any> = createStore(copyJson(store.get("$")));
        for (const acted of changes) {
            if (typeof acted?.id === "string" && applied.has(acted.id)) {
                continue;
            }
            const { actor: _actor, ...change } = acted;
            const parsed = parseMessage({ type: "change", change }, limits);
            if (!parsed.ok) {
                return `a change of ${namespace} is not valid: ${parsed.error.message}`;
            }
            //the device writes in its part; another writer's change it was sent may replace an ancestor of it too
            const within = gated?.has(change.id) === true
                ? hold.patterns?.some((pattern) => mayTouch(pattern, pathSteps(change.path)))
                : hold.patterns?.some((pattern) => patternCovers(pattern, change.path));
            if (!isChangePath(change.path, change.op) || isAtOrBelow(change.path, SERVER_PATH) || isSecret(change.path) || within !== true) {
                return `a device may not write ${change.path} of ${namespace}`;
            }
            const parent = parentOf(change.path);
            if (change.op !== "delete" && !createParents && parent !== "$" && !isComposite(trial.get(parent))) {
                return `${parent} of ${namespace} does not exist`;
            }
            if (gated?.has(change.id) !== true) {
                const gate = runHandlers("token", { ...change, base: revision }, undefined, trial);
                if ("reason" in gate) {
                    return `server logic refused the change of ${change.path} of ${namespace}`;
                }
                if (gate.adjusted) {
                    return `server logic would change the value at ${change.path} of ${namespace}`;
                }
            }
            try {
                applyChange(trial, change);
            }
            catch (error) {
                return `the change of ${change.path} of ${namespace} cannot be applied: ${errorName(error)}`;
            }
        }
        return undefined;
    };

    /**
     * Runs a device's changes in: when anything fails while applying them, everything is put back, so nothing of them is
     * applied, logged or pushed, and the failure is thrown
     */
    const atomically = <T>(batch: RevisedChange[], apply: () => T): T => {
        const before = { state: copyJson<{ [key: string]: JsonValue }>(store.get("$")), revision, log: [...log], applied: new Map(applied), unsaved, serial, dirty };
        try {
            return apply();
        }
        catch (error) {
            const now = store.get("$") as { [key: string]: JsonValue };
            for (const key of Object.keys(now)) {
                if (!(key in before.state)) {
                    store.delete(`$.${key}`);
                }
            }
            for (const [key, value] of Object.entries(before.state)) {
                applyChange(store, { path: `$.${key}`, op: "set", value });
            }
            revision = before.revision;
            log.splice(0, log.length, ...before.log);
            applied.clear();
            for (const [id, at] of before.applied) {
                applied.set(id, at);
            }
            ({ unsaved, serial, dirty } = before);
            report(CATEGORY, "Running %s changes of a device into %s failed, and nothing of them was kept: %s", [batch.length, namespace, errorName(error)]);
            throw error;
        }
    };

    /** A session for one change a caller hands over itself, whose ack goes to `answer` */
    const callerSession = (from: { clientId: string; access?: Access }, answer: (ack: Omit<AckMessage, "type">) => void, extra: Pick<Session, "waits" | "asRequest"> = {}): Session => ({
        connection: { send: () => undefined, close: () => undefined },
        welcomed: true,
        clientId: from.clientId,
        wire: createSyncWire(limits),
        ...(from.access === undefined ? {} : { access: from.access }),
        answer,
        ...extra
    });

    return {
        namespace,
        submit: (change, from) => {
            const parsed = parseMessage({ type: "change", change }, limits);
            if (!parsed.ok) {
                return { id: change.id, result: "rejected", reason: parsed.error.message, code: "invalid" };
            }
            let answer: Omit<AckMessage, "type"> | undefined;
            onChange(callerSession(from, (given) => {
                answer = given;
            }), copyJson<Change>(change));
            return answer ?? { id: change.id, result: "rejected", reason: "the change was not answered", code: "invalid" };
        },
        order: (change, from, orderOptions = {}) => {
            const parsed = parseMessage({ type: "change", change }, limits);
            if (!parsed.ok) {
                return Promise.resolve({ id: change.id, result: "rejected", reason: parsed.error.message, code: "invalid" });
            }
            return new Promise((resolve) => onChange(callerSession(from, resolve, { waits: true, ...(orderOptions.asRequest === true ? { asRequest: true } : {}) }), copyJson<Change>(change)));
        },
        hold: (hold) => {
            if (holding !== undefined || (hold.patterns === undefined && parts.size > 0)) {
                throw new Error(`${namespace} is held by a device already`);
            }
            if (hold.patterns === undefined) {
                holding = hold;
                report(CATEGORY, "A device holds %s from revision %s", [namespace, revision]);
                return;
            }
            parts.add(hold);
            report(CATEGORY, "A device holds %s patterns of %s from revision %s", [hold.patterns.length, namespace, revision]);
        },
        release: (hold) => {
            if (parts.delete(hold)) {
                report(CATEGORY, "A device's hold of part of %s ended at revision %s", [namespace, revision]);
                return;
            }
            if (holding !== hold) {
                return;
            }
            holding = undefined;
            report(CATEGORY, "The device's hold of %s ended at revision %s", [namespace, revision]);
            if (dirty) {
                queueSave();
            }
        },
        held: () => holding !== undefined,
        check: (changes, gated) => checkAccepted(changes, gated),
        checkFold: (hold, changes, gated) => checkFolded(hold, changes, gated),
        fold: (hold, changes, gated) => {
            if (!parts.has(hold)) {
                throw new Error(`${namespace} has no such part held by a device`);
            }
            const refused = checkFolded(hold, changes, gated);
            if (refused !== undefined) {
                throw new Error(refused);
            }
            const batch: RevisedChange[] = [];
            const revisions = atomically(batch, () =>
                changes.map((change) => {
                    const known = applied.get(change.id);
                    if (known !== undefined) {
                        return known;
                    }
                    const { id, path, op } = change;
                    const value = externalValue(path, change.value, false);
                    if ("reason" in value) {
                        throw new Error(value.reason);
                    }
                    const at = commit(value.value === undefined ? { id, path, op, base: revision } : { id, path, op, value: value.value, base: revision }, undefined, batch, change.actor).revision;
                    rememberApplied(id, at);
                    return at;
                })
            );
            push(batch);
            if (batch.length > 0) {
                report(CATEGORY, "Folded %s changes of a device that holds part of %s in, to revision %s", [batch.length, namespace, revision]);
            }
            return revisions;
        },
        accept: (changes, gated) => {
            if (holding === undefined) {
                throw new Error(`${namespace} is not held by a device`);
            }
            const refused = checkAccepted(changes, gated);
            if (refused !== undefined) {
                throw new Error(refused);
            }
            const batch: RevisedChange[] = [];
            atomically(batch, () => {
                for (const change of changes) {
                    if (change.revision <= revision) {
                        continue;
                    }
                    const { id, path, op, base } = change;
                    const value = externalValue(path, change.value, false);
                    if ("reason" in value) {
                        throw new Error(value.reason);
                    }
                    commit(value.value === undefined ? { id, path, op, base } : { id, path, op, value: value.value, base }, undefined, batch, change.actor);
                    rememberApplied(id, revision);
                }
            });
            push(batch);
            if (batch.length > 0) {
                report(CATEGORY, "Accepted %s changes of %s from the device that holds it, to revision %s", [batch.length, namespace, revision]);
            }
            return revision;
        },
        heldSave: () => {
            const taking = unsaved;
            const at = serial;
            const stored = storedNamespace();
            return {
                stored,
                landed: () => {
                    unsaved = Math.max(0, unsaved - taking);
                    if (serial === at) {
                        dirty = false;
                    }
                    if (refusing && unsaved < maxUnsaved) {
                        refusing = false;
                    }
                    markDurable(stored.revision);
                }
            };
        },
        decide: (decision, access) => decide(decision, access),
        requests: () => copyJson<StoredRequest[]>([...requests.values()]),
        connect: (connection, access) => {
            const session: Session = { connection, welcomed: false, clientId: "", wire: createSyncWire(limits), ...(access === undefined ? {} : { access }) };
            sessions.add(session);
            report(CATEGORY, "A client connected to %s: %s connections", [namespace, sessions.size]);
            return {
                receive: (data) => receive(session, data),
                close: () => {
                    if (sessions.delete(session)) {
                        report(CATEGORY, "Client %s left %s: %s connections", [session.clientId, namespace, sessions.size]);
                    }
                }
            };
        },
        onChange: (pattern, handler) => {
            const registered: RegisteredHandler = { pattern: patternOf(pattern), handler };
            handlers.push(registered);
            return () => {
                const index = handlers.indexOf(registered);
                if (index >= 0) {
                    handlers.splice(index, 1);
                }
            };
        },
        onEmit: (handler) => {
            emitHandlers.add(handler);
            return () => {
                emitHandlers.delete(handler);
            };
        },
        onChanges: (listener) => {
            changeListeners.add(listener);
            return () => {
                changeListeners.delete(listener);
            };
        },
        changesSince: (since) => {
            if (since === revision) {
                return [];
            }
            //the log is complete back to the revision before its first change
            const first = log[0];
            if (since > revision || first === undefined || since < first.revision - 1) {
                return undefined;
            }
            return copyJson<RevisedChange[]>(log.filter((logged) => logged.revision > since));
        },
        onApplied: (handler) => {
            appliedHandlers.add(handler);
            return () => {
                appliedHandlers.delete(handler);
            };
        },
        write: (write) => {
            checkWrite(write);
            checkHeld([write]);
            return serverWrite(write);
        },
        writeAll: (writes) => {
            writes.forEach(checkWrite);
            checkHeld(writes);
            const batch: RevisedChange[] = [];
            try {
                return writes.map((write) => serverWrite(write, batch));
            } finally {
                push(batch);
            }
        },
        get: (path) => {
            const value: unknown = path === "$" ? store.get("$") : store.get(path);
            return value === undefined ? undefined : copyJson<JsonValue>(value as JsonValue);
        },
        emit: (name, value) => {
            for (const session of sessions) {
                if (session.welcomed) {
                    send(session, value === undefined ? { type: "emit", name } : { type: "emit", name, value });
                }
            }
        },
        revision: () => revision,
        sessions: () => sessions.size,
        durable: () => durableRevision,
        whenDurable: (at = revision) => {
            //a revision no durable change reached is durable already: only ephemeral changes came after the watermark
            if (at <= durableRevision || (!dirty && !saveScheduled && log.filter((logged) => logged.revision > durableRevision && logged.revision <= at).every((logged) => logged.ephemeral === true))) {
                return Promise.resolve();
            }
            return new Promise<void>((resolve) => durableWaiters.push({ revision: at, resolve }));
        },
        onDurable: (listener) => {
            durableListeners.add(listener);
            return () => {
                durableListeners.delete(listener);
            };
        },
        state: () => copyJson(store.get("$")),
        undo,
        redo,
        history: () => copyJson<HistoryEntry[]>(history),
        readBytes: async (path, window) => {
            const found: ByteEntry[] = [];
            await bytesOf(refsOf(path, window?.from, window?.count), (entry) => found.push(entry));
            return found;
        },
        flush: async () => {
            if (saveScheduled) {
                //the scheduled save was queued first, so it has joined the chain when this resolves
                await new Promise<void>((resolve) => queueMicrotask(resolve));
            }
            await saving;
        },
        onClose: (listener) => {
            closeListeners.add(listener);
            return () => {
                closeListeners.delete(listener);
            };
        },
        close: () => {
            if (sweeping !== undefined) {
                clearInterval(sweeping);
            }
            report(CATEGORY, "Closed %s at revision %s with %s connections", [namespace, revision, sessions.size]);
            for (const session of [...sessions]) {
                sessions.delete(session);
                session.connection.close();
            }
            for (const listener of [...closeListeners]) {
                closeListeners.delete(listener);
                listener();
            }
        }
    };
};
