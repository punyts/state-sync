import { isReported, report } from "@punyts/core";
import { createStore, type PathPattern, type Store } from "@punyts/state";
import { applyChange, copyJson } from "./Apply.js";
import type { Change, JsonValue, RevisedChange } from "./Change.js";
import type { LocalStore } from "./LocalStore.js";
import type {
    HeldNamespace,
    SyncMessage,
    TokenBatch,
    TokenDeviceMessage,
    TokenDurable,
    TokenHeldMessage,
    TokenNodeMessage,
    TokenRefusalCode,
    TokenScopeEntry,
    TokenTakeMessage,
    WriteTokenClaims
} from "./Messages.js";
import { SERVER_PATH, isAtOrBelow, isChangePath } from "./Paths.js";
import type { SyncTransport, TransportConnection, TransportHandlers } from "./Transport.js";
import { DEFAULT_SYNC_LIMITS, parseMessage, type SyncLimits } from "./Validate.js";
import { createSyncWire, wireTypeOf, type SyncWire } from "./Wire.js";
import { heldPatterns, holdsWhole, patternHolds, readWriteToken, takeProofText, tokenBodyDigest, tokenProofText, type DeviceKey } from "./WriteToken.js";

/** The category of a device's write tokens: token ids, addresses, revisions and counts, never values */
const CATEGORY = "state-sync.holding";

/** The most change ids a held namespace remembers, to order a change a local client sent again once */
const MAX_APPLIED = 1000;

/** The namespace of the local store a device keeps its held tokens in (part `held`) */
export const HELD_TOKENS_NAMESPACE = "write-tokens";

/** How a token ended: given back, or fenced with the ids of the changes the node kept as requests */
export type TokenEnd = { readonly result: "returned" } | { readonly result: "fenced"; readonly requested: readonly string[] };

export type HeldStatus = "held" | "returning" | "returned" | "fenced";

/** A take or a message the node refused */
export class TokenRefusedError extends Error {
    constructor(readonly code: TokenRefusalCode, reason: string) {
        super(reason);
        this.name = "TokenRefusedError";
    }
}

/**
 * A write token a device holds: the authority of what it covers until it ends. A namespace it holds whole the device
 * keeps and orders itself; of one it holds in part it orders the changes in its patterns, and reads the rest as any
 * client does, from the node
 */
export interface HeldToken {
    readonly id: string;
    /** What the token says now (its lease moves on with each renewal) */
    claims(): WriteTokenClaims;
    status(): HeldStatus;
    /**
     * The revision of a namespace held whole, or the sequence of the last change ordered here in one held in part;
     * undefined for one the token does not hold
     */
    revision(address: string): number | undefined;
    /** How far a held namespace is durable: the last revision (or sequence, held in part) the node saved */
    durable(address: string): number | undefined;
    /** A copy of the state of a namespace held whole; undefined for one held in part, which the node keeps */
    state(address: string): { [key: string]: JsonValue } | undefined;
    /** The changes ordered here that the node has not saved yet */
    unsent(): number;
    /**
     * Orders a change of a held namespace here, as the authority: a step of the device's own that may touch several
     * namespaces of the token. Throws for a path the token does not cover (outside its patterns), or after it ended. A
     * change of a namespace held in part is applied by the node, when it folds it in
     */
    order(address: string, change: Omit<Change, "base"> & { base?: number }): RevisedChange;
    /**
     * The transport a sync client of a held namespace connects through: to the token while it holds the namespace whole,
     * and to `after` (the node) once it ended or when it holds it in part. Without `after` such a client stays offline
     */
    transport(address: string, after?: SyncTransport): SyncTransport;
    /** Gives the token back with what was not sent, when connected; resolves when the node answered */
    return(): Promise<TokenEnd>;
    /**
     * Gives the token back without what was ordered and not sent yet: for a step that failed half way, so that none of
     * it lands. Changes are streamed a microtask after they are ordered, so a step that orders synchronously and
     * discards in the same task sends nothing
     */
    discard(): Promise<TokenEnd>;
    /** Resolves when the token ended */
    ended(): Promise<TokenEnd>;
}

export interface TokenDeviceOptions {
    readonly key: DeviceKey;
    /** Keeps the held tokens and what was ordered under them across reloads, so changes made offline survive */
    readonly localStore?: LocalStore;
    /** How often a connected device renews its leases; a minute by default (an online lease is 5 minutes) */
    readonly heartbeatMs?: number;
    readonly limits?: Partial<SyncLimits>;
    /** The clock, for the times a take is signed with */
    readonly now?: () => number;
    /** The person the device is signed in as at its node: every take is signed for them */
    readonly subject: string;
}

export interface TokenTakeAsk {
    /** The entries of the scope: addresses with patterns, or prefixes with the namespaces under them */
    readonly scope: readonly TokenScopeEntry[];
    /** An offline lease: 24 hours by default, for a device that expects to go offline */
    readonly offline?: boolean;
    /** The grant of the permission entry the person writes the path by; none for the owner */
    readonly grant?: string;
}

/** A device's side of its node's write tokens (docs/design/statenet-write-token.md): one per device and node */
export interface TokenDevice {
    /** The device reached its node: messages go to `send`; held tokens are renewed and what they ordered is sent */
    connect(send: (message: TokenDeviceMessage) => void): void;
    /** The link to the node closed: tokens are kept, and ordering goes on */
    disconnect(): void;
    /** A message from the node */
    receive(message: TokenNodeMessage): void;
    /** Takes a token from the node; rejects with `TokenRefusedError`, or when not connected */
    take(ask: TokenTakeAsk): Promise<HeldToken>;
    /** The tokens held now, those restored from the local store included */
    tokens(): HeldToken[];
    /** Stops the heartbeat; the tokens stay in the local store */
    close(): void;
}

interface LocalSession {
    readonly handlers: TransportHandlers;
    readonly wire: SyncWire;
    welcomed: boolean;
    open: boolean;
}

interface Space {
    readonly address: string;
    /** What the token holds of it; `$` alone when it holds it whole */
    readonly patterns: readonly PathPattern[];
    /** Held whole: its state is kept and ordered here. In part: only the changes ordered here are kept */
    readonly whole: boolean;
    store: Store<any>;
    revision: number;
    durable: number;
    /** What was ordered and not saved by the node yet, oldest first */
    unsent: RevisedChange[];
    readonly applied: Map<string, number>;
    readonly sessions: Set<LocalSession>;
}

/** What the local store keeps of a held token */
interface KeptToken {
    token: string;
    status: HeldStatus;
    seq: number;
    grant?: string;
    spaces: Array<{ address: string; revision: number; durable: number; state: { [key: string]: JsonValue }; unsent: RevisedChange[] }>;
}

const errorName = (error: unknown) => (error instanceof Error ? error.name : typeof error);

/**
 * A device's write tokens. While it holds a token the device is the authority of the token's namespaces: it orders
 * every change of them, its own and those the node forwards from other writers, offline too, and keeps them (in the
 * local store when it has one). Whenever it is connected it streams what it ordered to the node, and the node saves
 * each stream as one aggregate batch. Giving the token back sends the rest. A sync client of a held namespace connects
 * to the token through `HeldToken.transport`, which speaks the sync protocol in memory
 */
export const createTokenDevice = (options: TokenDeviceOptions): TokenDevice => {
    const limits: SyncLimits = { ...DEFAULT_SYNC_LIMITS, ...options.limits };
    const heartbeatMs = Math.max(10, options.heartbeatMs ?? 60_000);
    const now = options.now ?? Date.now;
    const holdings = new Map<string, Holding>();
    const answers = new Map<number, { done: (message: TokenNodeMessage) => void; fail: (error: Error) => void }>();
    let nextRid = 1;
    let send: ((message: TokenDeviceMessage) => void) | undefined;
    let heartbeat: ReturnType<typeof setInterval> | undefined;
    let saveScheduled = false;

    const save = () => {
        saveScheduled = false;
        if (options.localStore === undefined) {
            return;
        }
        const kept: KeptToken[] = [...holdings.values()].filter((holding) => holding.phase === "held" || holding.phase === "returning").map((holding) => holding.kept());
        try {
            options.localStore.write(HELD_TOKENS_NAMESPACE, "held", kept as unknown as JsonValue);
        }
        catch (error) {
            report(CATEGORY, "Could not keep the held tokens: %s", [errorName(error)]);
        }
    };
    const scheduleSave = () => {
        if (options.localStore === undefined || saveScheduled) {
            return;
        }
        saveScheduled = true;
        queueMicrotask(save);
    };

    /** Sends a message and waits for the node's answer to it; rejects when not connected or the link drops */
    const ask = (message: Omit<TokenTakeMessage, "rid"> | Omit<TokenHeldMessage, "rid">): Promise<TokenNodeMessage> =>
        new Promise((done, fail) => {
            if (send === undefined) {
                fail(new Error("the device is not connected to its node"));
                return;
            }
            const rid = nextRid++;
            answers.set(rid, { done, fail });
            send({ ...message, rid } as TokenDeviceMessage);
        });

    class Holding implements HeldToken {
        readonly id: string;
        token: string;
        current: WriteTokenClaims;
        phase: HeldStatus;
        seq: number;
        /** The grant the token was taken with: sent with the return, for a node that no longer knows the token */
        readonly grant: string | undefined;
        readonly spaces = new Map<string, Space>();
        private streaming = false;
        private returning: Promise<TokenEnd> | undefined;
        private readonly endWaiters: Array<(end: TokenEnd) => void> = [];
        private end: TokenEnd | undefined;

        constructor(token: string, claims: WriteTokenClaims, status: HeldStatus, seq: number, grant?: string) {
            this.id = claims.id;
            this.grant = grant;
            this.token = token;
            this.current = claims;
            this.phase = status;
            this.seq = seq;
        }

        status = (): HeldStatus => this.phase;

        kept(): KeptToken {
            return {
                token: this.token,
                status: this.phase,
                seq: this.seq,
                ...(this.grant === undefined ? {} : { grant: this.grant }),
                spaces: [...this.spaces.values()].map((space) => ({ address: space.address, revision: space.revision, durable: space.durable, state: copyJson(space.store.get("$")), unsent: copyJson<RevisedChange[]>(space.unsent) }))
            };
        }

        claims = (): WriteTokenClaims => copyJson<WriteTokenClaims>(this.current);
        revision = (address: string) => this.spaces.get(address)?.revision;
        durable = (address: string) => this.spaces.get(address)?.durable;
        state = (address: string) => {
            const space = this.spaces.get(address);
            return space === undefined || !space.whole ? undefined : copyJson<{ [key: string]: JsonValue }>(space.store.get("$"));
        };
        unsent = () => [...this.spaces.values()].reduce((count, space) => count + space.unsent.length, 0);
        ended = (): Promise<TokenEnd> => (this.end !== undefined ? Promise.resolve(this.end) : new Promise((done) => this.endWaiters.push(done)));

        /** A signed message about this token */
        async signed(type: TokenHeldMessage["type"], batches?: TokenBatch[]): Promise<Omit<TokenHeldMessage, "rid">> {
            const seq = (this.seq = Math.max(this.seq + 1, now()));
            const token = this.token;
            scheduleSave();
            const grant = type === "token-return" ? this.grant : undefined;
            const proof = await options.key.sign(tokenProofText(type, this.id, seq, await tokenBodyDigest({ batches, grant })));
            return { type, token, seq, proof, ...(batches === undefined ? {} : { batches }), ...(grant === undefined ? {} : { grant }) };
        }

        batches(): TokenBatch[] {
            return [...this.spaces.values()].filter((space) => space.unsent.length > 0).map((space) => ({ address: space.address, changes: copyJson<RevisedChange[]>(space.unsent) }));
        }

        /**
         * Orders one change here: the next revision of its namespace (or the next sequence, held in part), kept to send,
         * and pushed to the local sessions of a namespace held whole
         */
        place(space: Space, change: Change, from?: LocalSession): RevisedChange {
            const known = space.applied.get(change.id);
            if (known !== undefined) {
                const logged = space.unsent.find((each) => each.id === change.id);
                return logged ?? { ...copyJson<Change>(change), revision: known };
            }
            if (space.whole) {
                applyChange(space.store, change);
            }
            space.revision++;
            const revised: RevisedChange = { ...copyJson<Change>(change), revision: space.revision };
            space.unsent.push(revised);
            space.applied.set(change.id, space.revision);
            if (space.applied.size > MAX_APPLIED) {
                space.applied.delete(space.applied.keys().next().value as string);
            }
            for (const session of space.sessions) {
                if (session !== from && session.welcomed) {
                    deliver(session, { type: "changes", changes: [copyJson<RevisedChange>(revised)] });
                }
            }
            if (isReported(CATEGORY)) {
                report(CATEGORY, "Ordered the %s at %s of %s under token %s at revision %s", [change.op, change.path, space.address, this.id, space.revision]);
            }
            scheduleSave();
            this.scheduleStream();
            return revised;
        }

        order = (address: string, change: Omit<Change, "base"> & { base?: number }): RevisedChange => {
            const space = this.spaces.get(address);
            if (space === undefined || this.phase !== "held") {
                throw new Error(`token ${this.id} does not hold ${address}`);
            }
            if (!isChangePath(change.path, change.op) || isAtOrBelow(change.path, SERVER_PATH) || !space.patterns.some((pattern) => patternHolds(pattern, change.path))) {
                throw new Error(`token ${this.id} does not cover ${change.path} of ${address}`);
            }
            return this.place(space, { ...change, base: change.base ?? space.revision } as Change);
        };

        /** Another writer's change the node forwarded: ordered here like any other, and answered by the stream */
        forwarded(address: string, change: Change): void {
            const space = this.spaces.get(address);
            const parsed = parseMessage({ type: "change", change }, limits);
            if (space === undefined || this.phase !== "held" || !parsed.ok || isAtOrBelow(change.path, SERVER_PATH)) {
                report(CATEGORY, "Ignored a forwarded change of %s under token %s", [address, this.id]);
                return;
            }
            try {
                this.place(space, change);
            }
            catch (error) {
                // it cannot apply here (a missing parent): the node orders it itself when the token ends
                report(CATEGORY, "Could not order a forwarded change of %s under token %s: %s", [address, this.id, errorName(error)]);
            }
        }

        scheduleStream(): void {
            if (this.streaming || this.phase !== "held" || send === undefined) {
                return;
            }
            this.streaming = true;
            queueMicrotask(() => void this.stream());
        }

        /** Sends what was ordered and not sent; once answered, sends what came meanwhile */
        async stream(): Promise<void> {
            try {
                while (this.phase === "held" && send !== undefined) {
                    const batches = this.batches();
                    if (batches.length === 0) {
                        return;
                    }
                    const answer = await ask(await this.signed("token-stream", batches));
                    if (answer.type === "token-accepted") {
                        const before = this.unsent();
                        this.durableTo(answer.durable);
                        // nothing became durable (the node could not save yet): sent again with the next heartbeat
                        if (this.unsent() >= before) {
                            return;
                        }
                        continue;
                    }
                    if (answer.type === "token-fenced") {
                        // the node fenced the token: the rest goes back, and the node keeps it as requests
                        this.ending();
                        return;
                    }
                    if (answer.type === "token-refused") {
                        // refused for good: the token is over, and the rest goes back to be kept as requests
                        if (answer.code !== "failed") {
                            this.ending();
                        }
                        return;
                    }
                    return;
                }
            }
            catch (error) {
                report(CATEGORY, "Could not send what token %s ordered: %s", [this.id, errorName(error)]);
            }
            finally {
                this.streaming = false;
            }
        }

        /** The node saved up to these revisions: they are durable, and no longer to send */
        durableTo(durable: readonly TokenDurable[]): void {
            for (const { address, revision } of durable) {
                const space = this.spaces.get(address);
                if (space === undefined || revision <= space.durable) {
                    continue;
                }
                space.durable = revision;
                space.unsent = space.unsent.filter((change) => change.revision > revision);
                for (const session of space.sessions) {
                    if (session.welcomed) {
                        deliver(session, { type: "durable", revision });
                    }
                }
            }
            scheduleSave();
        }

        async renew(): Promise<void> {
            if (this.phase === "returning") {
                void this.giveBack();
                return;
            }
            if (this.phase !== "held" || send === undefined) {
                return;
            }
            try {
                const answer = await ask(await this.signed("token-renew"));
                if (answer.type === "token-renewed") {
                    const claims = readWriteToken(answer.token);
                    if (claims !== undefined && claims.id === this.id) {
                        this.token = answer.token;
                        this.current = claims;
                        scheduleSave();
                    }
                    this.scheduleStream();
                }
                else if (answer.type === "token-fenced" || (answer.type === "token-refused" && answer.code !== "failed")) {
                    this.ending();
                }
            }
            catch (error) {
                report(CATEGORY, "Could not renew token %s: %s", [this.id, errorName(error)]);
            }
        }

        /** The node ended the token: no more ordering here, and what was not sent goes back */
        ending(): void {
            if (this.phase === "held") {
                this.phase = "returning";
                scheduleSave();
            }
            queueMicrotask(() => void this.giveBack());
        }

        return = (): Promise<TokenEnd> => {
            if (this.end !== undefined) {
                return Promise.resolve(this.end);
            }
            if (this.phase === "held") {
                this.phase = "returning";
                scheduleSave();
            }
            void this.giveBack();
            return this.ended();
        };

        discard = (): Promise<TokenEnd> => {
            for (const space of this.spaces.values()) {
                space.unsent = [];
            }
            return this.return();
        };

        /** Sends the rest with the token back (or, fenced, as requests); again on the next connection when the link drops */
        async giveBack(): Promise<void> {
            if (this.end !== undefined || this.returning !== undefined || send === undefined) {
                return;
            }
            const attempt = (async (): Promise<TokenEnd> => {
                const answer = await ask(await this.signed("token-return", this.batches()));
                if (answer.type === "token-returned") {
                    this.durableTo(answer.durable);
                    return this.finish({ result: "returned" }, "returned");
                }
                if (answer.type === "token-fenced") {
                    return this.finish({ result: "fenced", requested: answer.requested }, "fenced");
                }
                if (answer.type === "token-refused" && answer.code !== "failed") {
                    return this.finish({ result: "fenced", requested: [] }, "fenced");
                }
                throw new Error(answer.type === "token-refused" ? answer.reason : `unexpected ${answer.type}`);
            })();
            this.returning = attempt;
            try {
                await attempt;
            }
            catch (error) {
                report(CATEGORY, "Could not give token %s back: %s", [this.id, errorName(error)]);
            }
            finally {
                this.returning = undefined;
            }
        }

        finish(end: TokenEnd, status: HeldStatus): TokenEnd {
            if (this.end !== undefined) {
                return this.end;
            }
            this.end = end;
            this.phase = status;
            holdings.delete(this.id);
            report(CATEGORY, "Token %s ended %s with %s changes kept as requests", [this.id, end.result, end.result === "fenced" ? end.requested.length : 0]);
            for (const space of this.spaces.values()) {
                for (const session of [...space.sessions]) {
                    closeSession(space, session);
                }
            }
            scheduleSave();
            for (const waiter of this.endWaiters.splice(0)) {
                waiter(end);
            }
            return end;
        }

        transport = (address: string, after?: SyncTransport): SyncTransport => {
            /** Whether a client of this transport was welcomed by the node with its state after a fenced end */
            let caughtUp = false;
            return {
                connect: (handlers) => {
                    const space = this.spaces.get(address);
                    if (space !== undefined && !space.whole) {
                        //held in part: the node keeps the namespace, and folds in what is ordered here
                        if (after === undefined) {
                            queueMicrotask(handlers.onClose);
                            return { send: () => undefined, close: () => undefined };
                        }
                        return after.connect(handlers);
                    }
                    if (space === undefined || this.end !== undefined) {
                        if (after === undefined) {
                            queueMicrotask(handlers.onClose);
                            return { send: () => undefined, close: () => undefined };
                        }
                        if (this.end?.result !== "fenced" || caughtUp) {
                            return after.connect(handlers);
                        }
                        return this.afterFence(after, handlers, () => {
                            caughtUp = true;
                        });
                    }
                    return this.openSession(space, handlers);
                }
            };
        };

        /**
         * A client's connection to the node after the token was fenced: what the client holds is the device's history,
         * which the node's differs from past the last change the device sent, so its hello asks from revision 0 and the
         * node welcomes it with a snapshot rather than a log, until one welcome arrived
         */
        afterFence(after: SyncTransport, handlers: TransportHandlers, welcomed: () => void): TransportConnection {
            const connection = after.connect({
                ...handlers,
                onMessage: (data) => {
                    if (wireTypeOf(data) === "welcome") {
                        welcomed();
                    }
                    handlers.onMessage(data);
                }
            });
            return {
                send: (data) => {
                    if (typeof data === "string") {
                        try {
                            const message = JSON.parse(data) as { type?: unknown };
                            if (message.type === "hello") {
                                connection.send(JSON.stringify({ ...message, revision: 0 }));
                                return;
                            }
                        }
                        catch {
                            // not JSON: sent as it is
                        }
                    }
                    connection.send(data);
                },
                close: () => connection.close()
            };
        }

        /** A sync client's session with a held namespace, in memory: hello, change, and their answers */
        openSession(space: Space, handlers: TransportHandlers): TransportConnection {
            const session: LocalSession = { handlers, wire: createSyncWire(limits), welcomed: false, open: true };
            space.sessions.add(session);
            queueMicrotask(() => {
                if (session.open) {
                    handlers.onOpen();
                }
            });
            return {
                send: (data) => {
                    queueMicrotask(() => {
                        if (session.open) {
                            this.fromSession(space, session, data);
                        }
                    });
                },
                close: () => {
                    session.open = false;
                    space.sessions.delete(session);
                }
            };
        }

        fromSession(space: Space, session: LocalSession, data: string | Uint8Array): void {
            const parsed = session.wire.read(data);
            if (!parsed.ok) {
                deliver(session, parsed.error);
                return;
            }
            const message = parsed.message;
            if (message.type === "hello") {
                const at = message.revision === space.revision ? { changes: [] } : { snapshot: copyJson<JsonValue>(space.store.get("$")) };
                deliver(session, { type: "welcome", namespace: message.namespace, revision: space.revision, ...at, durable: space.durable });
                session.welcomed = true;
                return;
            }
            if (message.type !== "change" || !session.welcomed) {
                return;
            }
            const change = message.change;
            if (this.phase !== "held") {
                deliver(session, { type: "ack", id: change.id, result: "rejected", reason: `token ${this.id} is being returned`, code: "unavailable" });
                return;
            }
            if (isAtOrBelow(change.path, SERVER_PATH) || !space.whole) {
                deliver(session, { type: "ack", id: change.id, result: "rejected", reason: `token ${this.id} does not cover ${change.path}`, code: "access" });
                return;
            }
            let revised: RevisedChange;
            try {
                revised = this.place(space, change, session);
            }
            catch {
                deliver(session, { type: "ack", id: change.id, result: "rejected", reason: `the change of ${change.path} cannot be applied`, code: "invalid" });
                return;
            }
            deliver(session, { type: "ack", id: change.id, result: "applied", revision: revised.revision });
        }
    }

    const deliver = (session: LocalSession, message: SyncMessage) => {
        const data = session.wire.write(message);
        queueMicrotask(() => {
            if (session.open) {
                session.handlers.onMessage(data);
            }
        });
    };

    const closeSession = (space: Space, session: LocalSession) => {
        session.open = false;
        space.sessions.delete(session);
        queueMicrotask(session.handlers.onClose);
    };

    const spaceOf = (claims: WriteTokenClaims, namespace: HeldNamespace | KeptToken["spaces"][number], durable: number, unsent: RevisedChange[] = []): Space => {
        const patterns = heldPatterns(claims, namespace.address);
        return {
            address: namespace.address,
            patterns,
            whole: holdsWhole(patterns),
            store: createStore(copyJson(namespace.state ?? {})),
            revision: namespace.revision ?? 0,
        durable,
        unsent: copyJson<RevisedChange[]>(unsent),
            applied: new Map(unsent.map((change) => [change.id, change.revision])),
            sessions: new Set()
        };
    };

    // the tokens a reload left held, with what they ordered
    const restored = options.localStore?.read(HELD_TOKENS_NAMESPACE, "held");
    for (const kept of Array.isArray(restored) ? (restored as unknown as KeptToken[]) : []) {
        const claims = typeof kept?.token === "string" ? readWriteToken(kept.token) : undefined;
        if (claims === undefined || claims.device !== options.key.publicKey || !Array.isArray(kept.spaces)) {
            continue;
        }
        const holding = new Holding(kept.token, claims, kept.status === "returning" ? "returning" : "held", typeof kept.seq === "number" ? kept.seq : 0, typeof kept.grant === "string" ? kept.grant : undefined);
        for (const space of kept.spaces) {
            holding.spaces.set(space.address, spaceOf(claims, space, space.durable, space.unsent));
        }
        holdings.set(holding.id, holding);
        report(CATEGORY, "Restored token %s with %s changes to send", [holding.id, holding.unsent()]);
    }

    const beat = () => {
        for (const holding of [...holdings.values()]) {
            void holding.renew();
        }
    };

    return {
        connect: (sender) => {
            send = sender;
            report(CATEGORY, "Connected to the node with %s tokens held", [holdings.size]);
            beat();
            heartbeat ??= setInterval(beat, heartbeatMs);
            (heartbeat as { unref?: () => void }).unref?.();
        },
        disconnect: () => {
            send = undefined;
            if (heartbeat !== undefined) {
                clearInterval(heartbeat);
                heartbeat = undefined;
            }
            for (const { fail } of answers.values()) {
                fail(new Error("the link to the node closed"));
            }
            answers.clear();
            report(CATEGORY, "Disconnected from the node with %s tokens held", [holdings.size]);
        },
        receive: (message) => {
            switch (message.type) {
                case "token-forward":
                    holdings.get(message.id)?.forwarded(message.address, message.change);
                    return;
                case "token-recall":
                    report(CATEGORY, "The node recalls token %s", [message.id]);
                    void holdings.get(message.id)?.return();
                    return;
                case "token-fenced":
                    if (message.rid === undefined) {
                        report(CATEGORY, "The node fenced token %s", [message.id]);
                        holdings.get(message.id)?.ending();
                        return;
                    }
                    break;
                default:
                    break;
            }
            const rid = "rid" in message ? message.rid : undefined;
            if (rid === undefined) {
                return;
            }
            const waiting = answers.get(rid);
            answers.delete(rid);
            waiting?.done(message);
        },
        take: async (wanted) => {
            const at = now();
            const scope = copyJson<TokenScopeEntry[]>(wanted.scope as TokenScopeEntry[]);
            const proof = await options.key.sign(takeProofText(scope, at, { offline: wanted.offline === true, ...(wanted.grant === undefined ? {} : { grant: wanted.grant }), subject: options.subject }));
            const answer = await ask({
                type: "token-take",
                scope,
                key: options.key.publicKey,
                at,
                proof,
                ...(wanted.offline === true ? { offline: true } : {}),
                ...(wanted.grant === undefined ? {} : { grant: wanted.grant })
            });
            if (answer.type === "token-refused") {
                throw new TokenRefusedError(answer.code, answer.reason);
            }
            const claims = answer.type === "token-granted" ? readWriteToken(answer.token) : undefined;
            if (answer.type !== "token-granted" || claims === undefined) {
                throw new TokenRefusedError("invalid", `the node answered a take with ${answer.type}`);
            }
            const holding = new Holding(answer.token, claims, "held", 0, wanted.grant);
            for (const namespace of answer.namespaces) {
                holding.spaces.set(namespace.address, spaceOf(claims, namespace, namespace.revision ?? 0));
            }
            holdings.set(holding.id, holding);
            scheduleSave();
            report(CATEGORY, "Took token %s over %s namespaces", [holding.id, holding.spaces.size]);
            return holding;
        },
        tokens: () => [...holdings.values()],
        close: () => {
            if (heartbeat !== undefined) {
                clearInterval(heartbeat);
                heartbeat = undefined;
            }
            if (saveScheduled) {
                save();
            }
        }
    };
};
