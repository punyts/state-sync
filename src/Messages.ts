import type { Change, JsonValue, RevisedChange } from "./Change.js";

/**
 * The version of the sync protocol a client sends in hello. Protocol 4 is binary after hello
 * (docs/design/statenet-wire-format.md, `createSyncWire`); it has the durable watermark, ephemeral changes and requests
 * (docs/design/statenet-requests.md) of the text protocols it replaced
 */
export const PROTOCOL_VERSION = 4;

/** The versions an authority speaks: a hello of another is `invalid-message` */
export const PROTOCOL_VERSIONS: readonly number[] = [PROTOCOL_VERSION];

/** A client opens a connection: the namespace it syncs and the revision its state is at (0 for none) */
export interface HelloMessage {
    type: "hello";
    namespace: string;
    revision: number;
    clientId: string;
    protocol: number;
    /**
     * The session follows requests only: its welcome carries the requests and no changes, and it gets
     * `requested` and `decided` but no `changes` or `durable`. A relay that serves a namespace's state from its
     * cache opens one to the owner for a browser's requests
     */
    requests?: true;
}

/**
 * The authority answers hello with the changes since the client's revision, or a snapshot of the whole namespace when
 * those changes are no longer in its log. Exactly one of changes and snapshot is present.
 */
export interface WelcomeMessage {
    type: "welcome";
    namespace: string;
    revision: number;
    changes?: RevisedChange[];
    snapshot?: JsonValue;
    /** How far the namespace is durable, so changes up to it are committed */
    durable?: number;
    /** The requests the client sent, and those it may decide (empty when there are none) */
    requests?: SyncRequest[];
}

/** The authority sends changes other clients or server logic made */
export interface ChangesMessage {
    type: "changes";
    changes: RevisedChange[];
}

/**
 * Everything up to `revision` is durable (stored where it survives the authority), so a listener marks
 * the changes up to it committed; the ones after it are pending
 */
export interface DurableMessage {
    type: "durable";
    revision: number;
}

/** A client sends one change to the authority */
export interface ChangeMessage {
    type: "change";
    change: Change;
}

export type AckResult = "applied" | "adjusted" | "rejected" | "requested" | "passed";

/**
 * The authority answers a change:
 * - applied: the change is in at revision
 * - adjusted: server logic changed it; value is what the path holds at revision
 * - rejected: the change is not in; reason says why, and code what kind of refusal it is
 * - requested: the change is not in; it waits as a request of the same id for someone to decide it
 * - passed: the change was at a secret path; server logic had it, and nothing of it is kept or sent on
 */
export interface AckMessage {
    type: "ack";
    id: string;
    result: AckResult;
    revision?: number;
    value?: JsonValue;
    reason?: string;
    code?: RejectionCode;
}

/**
 * The kind of a rejection, which a client may show without the reason (server logic may put values in a reason):
 * - unsaved: the authority holds too many changes that are not saved yet; the same change may pass later
 * - access: the connection may not write there
 * - invalid: the change cannot be applied (a server-only path, a missing parent)
 * - logic: server logic refused it
 * - unavailable: no authority could take it (the node stopped, the owner moved, the authority closed)
 */
export const REJECTION_CODES = ["unsaved", "access", "invalid", "logic", "unavailable"] as const;
export type RejectionCode = (typeof REJECTION_CODES)[number];

/** True for a rejection code of the closed list */
export const isRejectionCode = (value: unknown): value is RejectionCode => (REJECTION_CODES as readonly unknown[]).includes(value);

/**
 * Where a request is: pending until someone decides it (approved, rejected), its requester takes it back (withdrawn),
 * its time runs out (expired), or the permission it rests on is revoked (revoked)
 */
export const REQUEST_STATUSES = ["pending", "approved", "rejected", "expired", "withdrawn", "revoked"] as const;
export type RequestStatus = (typeof REQUEST_STATUSES)[number];

/** A request as a client is sent it: the change (its id is the request's), who sent it and where it is */
export interface SyncRequest {
    id: string;
    path: string;
    op: Change["op"];
    value?: JsonValue;
    /** The revision the requester's state was at */
    base: number;
    /** The access subject that sent it */
    by: string;
    /** Whether the client's own access sent it */
    mine: boolean;
    /** When it was made and when it expires, in milliseconds since the epoch */
    at: number;
    until: number;
    status: RequestStatus;
    decidedAt?: number;
    /** Why a rejected one was: logic or invalid when approving it failed */
    code?: RejectionCode;
    /** The decider's note to a rejection */
    note?: string;
}

/** A new request, to its requester and to each client that may decide it */
export interface RequestedMessage {
    type: "requested";
    request: SyncRequest;
}

/** A request was decided, to its requester and to each client that may decide it */
export interface DecidedMessage {
    type: "decided";
    id: string;
    status: Exclude<RequestStatus, "pending">;
    decidedAt: number;
    code?: RejectionCode;
    note?: string;
}

/** A client that may decide a request approves it */
export interface ApproveMessage {
    type: "approve";
    id: string;
}

/** A client that may decide a request rejects it, with a note for the requester */
export interface RejectMessage {
    type: "reject";
    id: string;
    note?: string;
}

/** The requester takes a pending request back */
export interface WithdrawMessage {
    type: "withdraw";
    id: string;
}

/**
 * The client asks the authority to undo the newest change in the namespace's history, or redo the newest undone one
 * (`AuthorityOptions.history`). The authority writes the result as a server write: every client gets it as a change,
 * and no server logic runs for it
 */
export interface HistoryMessage {
    type: "undo" | "redo";
}

/** A named event with an optional value, outside the state (a command, a notice) */
export interface EmitMessage {
    type: "emit";
    name: string;
    value?: JsonValue;
}

/**
 * A client reads byte values by path (docs/design/statenet-media.md, "Every byte is state"): the byte references at or
 * below `path`, or, with `count`, those below `count` entries of the ordered map at `path` from the key `from` (from
 * its first when absent): a window, such as `segments` from `s40`, 8 of them. Answered by one or more `bytes` with the
 * same `rid`, the last of them `done`
 */
export interface ReadMessage {
    type: "read";
    rid: number;
    path: string;
    from?: string;
    count?: number;
}

/** A byte value a read found: its path, its bytes and, for a block, its compression */
export interface ByteEntry {
    path: string;
    bytes: Uint8Array;
    prefix?: string;
}

/** Part of the answer to a read; `error` when it could not be read (no access, the bytes are gone) */
export interface BytesMessage {
    type: "bytes";
    rid: number;
    values: ByteEntry[];
    done: boolean;
    error?: string;
}

/** A refusal: the message was malformed, too large, or not allowed */
export interface ErrorMessage {
    type: "error";
    code: string;
    message: string;
}

export type SyncMessage =
    | HelloMessage
    | WelcomeMessage
    | ChangesMessage
    | ChangeMessage
    | AckMessage
    | DurableMessage
    | EmitMessage
    | ErrorMessage
    | RequestedMessage
    | DecidedMessage
    | ApproveMessage
    | RejectMessage
    | WithdrawMessage
    | HistoryMessage
    | ReadMessage
    | BytesMessage;

export type SyncMessageType = SyncMessage["type"];

/**
 * The error code of an authority, or of the server in front of it, that no longer lets this client have the namespace
 * (its access was revoked): the client deletes what it keeps of the namespace and stops for good
 * (`SyncClientOptions.onRevoked`)
 */
export const REVOKED_CODE = "revoked";

/**
 * The error codes an authority answers a decision it does not make with: the request is not there or not pending
 * (no-request), the client may not make it (not-allowed), the namespace holds too many unsaved changes (unsaved), or
 * a device holds the namespace's write token, so nothing is approved until it ends (held)
 */
export const REQUEST_ERROR_CODES = ["no-request", "not-allowed", "unsaved", "held"] as const;
export type RequestErrorCode = (typeof REQUEST_ERROR_CODES)[number];

/** The error codes parseMessage gives */
export type SyncErrorCode = "invalid-json" | "too-large" | "invalid-message";

/**
 * One entry of a write token's scope (docs/design/statenet-write-token.md, "Scopes"): an address and a path pattern
 * under its `$`, whose segments are keys, `*` (any one key) or `**` (any depth, itself included; last segment only),
 * or an address prefix of one owner (`<owner>/component/`) with the namespaces under it that are taken, whose pattern is
 * `$`. A token covers what its patterns match and everything under it. A pattern of `$` holds the whole namespace: the
 * device orders all of it. Any other holds part of it: the node orders the rest
 */
export type TokenScopeEntry =
    | { readonly address: string; readonly pattern: string }
    | { readonly prefix: string; readonly pattern: string; readonly addresses: readonly string[] };

/** What a write token covers: entries of one owner */
export type TokenScope = readonly TokenScopeEntry[];

/** What a write token says, signed by the node that issued it */
export interface WriteTokenClaims {
    /** The token's id */
    readonly id: string;
    /** The node that signed it and orders its namespaces when it ends */
    readonly node: string;
    /** The owner of every namespace it covers */
    readonly owner: string;
    /** What it covers: no other token may be taken over any of it */
    readonly scope: TokenScope;
    /** The device's public key (Ed25519, SPKI DER in base64url): every message about the token is signed with it */
    readonly device: string;
    /** Who took it */
    readonly subject: string;
    /** The agent that took it for the subject, by id: the actor of the changes ordered under it */
    readonly agent?: string;
    /** The permission entry it was granted from; none for the owner's own token. Revoking the entry recalls it */
    readonly entry?: string;
    /** The owner's token epoch at the node when it was taken */
    readonly epoch: number;
    /** When it was signed and when its lease ends, in milliseconds since the epoch */
    readonly issued: number;
    readonly until: number;
    /** An offline lease (24 hours by default), not one renewed by heartbeat (5 minutes) */
    readonly offline: boolean;
}

/**
 * A namespace as a device takes it: a whole one with its state at a revision; a part one with neither, since the device
 * reads it as any client does
 */
export interface HeldNamespace {
    readonly address: string;
    readonly revision?: number;
    readonly state?: { [key: string]: JsonValue };
}

/**
 * The changes a device ordered in one namespace, oldest first. In a namespace held whole each is at its revision of the
 * namespace; in one held in part at the device's own sequence there (1, 2, …), and the node folds them into the
 * namespace's history under its next revisions
 */
export interface TokenBatch {
    readonly address: string;
    readonly changes: readonly RevisedChange[];
}

/**
 * How far each namespace of a token is durable, after the node saved what the device sent: a revision of a namespace held
 * whole, the device's sequence in one held in part
 */
export interface TokenDurable {
    readonly address: string;
    readonly revision: number;
}

/**
 * Why a node refused a token message: the person may not write the path (access), the owner's policy does not let a
 * device take it (policy), another token covers part of it (held), the node does not order a namespace of it
 * (elsewhere), the message is not valid or its changes do not follow (invalid), its proof does not check (proof),
 * the node knows no such token (unknown), or the node could not save (failed; the device sends it again)
 */
export const TOKEN_REFUSAL_CODES = ["access", "policy", "held", "elsewhere", "invalid", "proof", "unknown", "failed"] as const;
export type TokenRefusalCode = (typeof TOKEN_REFUSAL_CODES)[number];

/**
 * A device asks its node for the write token of a scope. `key` is the device's public key; `proof` signs
 * `takeProofText(scope, at, { offline, grant, subject })` with it, so no part of the take can be changed, and a proof is
 * taken once. `grant` is the token of the permission entry the person writes the scope by (none for the owner)
 */
export interface TokenTakeMessage {
    type: "token-take";
    rid: number;
    scope: TokenScopeEntry[];
    key: string;
    at: number;
    proof: string;
    offline?: boolean;
    grant?: string;
}

/**
 * The messages a device sends about a token it holds, each with the token, a sequence number that only grows and a
 * proof that signs `tokenProofText(type, id, seq, tokenBodyDigest({ batches, grant }))` with the device's key:
 * - token-renew: the heartbeat, which renews the lease
 * - token-stream: what the device ordered and has not sent, saved by the node as one aggregate batch
 * - token-return: the rest, and the token back. It carries the grant the token was taken with, so a node that no longer
 *   knows the token (it restarted, or answered a return that was lost) keeps the changes as requests by its holder
 */
export interface TokenHeldMessage {
    type: "token-renew" | "token-stream" | "token-return";
    rid: number;
    token: string;
    seq: number;
    proof: string;
    batches?: TokenBatch[];
    grant?: string;
}

export type TokenDeviceMessage = TokenTakeMessage | TokenHeldMessage;

/**
 * What a node sends a device about its tokens:
 * - token-granted: the token, and each namespace it holds (with its state when held whole)
 * - token-renewed: the token with its lease renewed
 * - token-accepted / token-returned: what the device sent is saved; the token is held still / back at the node
 * - token-fenced: the token ended without being returned (its lease ran out, a recall found the device away, or the
 *   node no longer knows it); the changes the device sent after the fence were kept as requests (`requested`, their ids)
 * - token-refused: the message was refused, with a code of `TOKEN_REFUSAL_CODES`
 * - token-forward: another writer's change of a held namespace, for the device to order
 * - token-recall: give the token back now
 */
export type TokenNodeMessage =
    | { type: "token-granted"; rid: number; token: string; namespaces: HeldNamespace[] }
    | { type: "token-renewed"; rid: number; token: string }
    | { type: "token-accepted"; rid: number; durable: TokenDurable[] }
    | { type: "token-returned"; rid: number; durable: TokenDurable[] }
    | { type: "token-fenced"; rid?: number; id: string; requested: string[] }
    | { type: "token-refused"; rid: number; code: TokenRefusalCode; reason: string }
    | { type: "token-forward"; id: string; address: string; change: Change }
    | { type: "token-recall"; id: string };
