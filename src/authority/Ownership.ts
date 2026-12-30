import { report } from "@punyts/core";
import type { Change, JsonValue } from "../Change.js";
import type { RejectionCode } from "../Messages.js";
import { createAuthority, type Authority } from "./Authority.js";
import type { Access, GrantContext } from "./Grants.js";
import { isResave, type StoredNamespace } from "./NamespaceStorage.js";

/** The category of an owner node's reports: addresses, node ids and epochs, never values */
const CATEGORY = "state-sync.ownership";

/** Which node holds a namespace's authority, under which epoch, and until when its lease runs */
export interface OwnershipRecord {
    readonly address: string;
    readonly node: string;
    readonly epoch: number;
    /** Milliseconds since the epoch */
    readonly leaseUntil: number;
}

/**
 * Where ownership is kept (docs/design/statenet-relays.md, "One writer at a time"): `namespace_owner` in Postgres.
 * Every change of ownership is a compare-and-swap that raises the epoch by one
 */
export interface OwnershipStore {
    get(address: string): Promise<OwnershipRecord | undefined>;
    /**
     * Takes ownership: when nobody owns the namespace, when the owner's lease ran out (a takeover), when the record names
     * `node` already (a namespace another node gave it by name), or when `fromEpoch` is the current epoch (a handoff).
     * Undefined when refused
     */
    take(address: string, node: string, leaseMs: number, fromEpoch?: number): Promise<OwnershipRecord | undefined>;
    /**
     * Renews the leases of every namespace one node hosts, in one call, and gives the addresses the node still owns at
     * their epochs: one it lost is left out
     */
    renew(node: string, leases: readonly Lease[], leaseMs: number): Promise<string[]>;
}

/** A namespace a node hosts, at the epoch it took it under */
export interface Lease {
    readonly address: string;
    readonly epoch: number;
}

/**
 * Storage that knows epochs: a save from an epoch older than the newest it has seen for the namespace is refused, and
 * one that landed already under its own epoch (`isResave`: at or below its revision and serial) writes nothing (it is
 * a save sent again: one owner's save of a serial is always the same), so a resend after a restart neither writes twice
 * nor takes the state back. The serial counts what takes no revision too: a $.server write, a request
 */
export interface EpochStorage {
    load(address: string): Promise<StoredNamespace | undefined>;
    save(address: string, stored: StoredNamespace, epoch: number): Promise<void>;
    /**
     * Saves several namespaces of one owner whole, in one transaction (docs/design/statenet-write-token.md, "Return"):
     * each fenced by its own epoch, so one save from an older epoch throws `FencedError` and nothing is written; a save
     * that landed already (`isResave`) writes nothing. A storage without it takes no batch of more than one namespace
     */
    saveBatch?(saves: readonly BatchSave[]): Promise<void>;
}

/** One namespace of a batch save, under the epoch its node holds it under */
export interface BatchSave {
    readonly address: string;
    readonly stored: StoredNamespace;
    readonly epoch: number;
}

/** Thrown by an `EpochStorage` for a save from an older epoch: the node lost ownership */
export class FencedError extends Error {
    constructor(
        readonly address: string,
        /** The epoch of the refused save */
        readonly epoch: number,
        /** The newest epoch the namespace was saved under */
        readonly current: number
    ) {
        super(`${address} is at epoch ${current}: a write from epoch ${epoch} is refused`);
        this.name = "FencedError";
    }
}

/** Ownership in memory, for tests and one process */
export const createMemoryOwnershipStore = (now: () => number = Date.now): OwnershipStore => {
    const records = new Map<string, OwnershipRecord>();
    return {
        get: async (address) => records.get(address),
        take: async (address, node, leaseMs, fromEpoch) => {
            const current = records.get(address);
            const free = current === undefined || current.leaseUntil <= now() || current.node === node || (fromEpoch !== undefined && current.epoch === fromEpoch);
            if (!free) {
                return undefined;
            }
            const next: OwnershipRecord = { address, node, epoch: (current?.epoch ?? 0) + 1, leaseUntil: now() + leaseMs };
            records.set(address, next);
            return next;
        },
        renew: async (node, leases, leaseMs) => leases.flatMap(({ address, epoch }) => {
            const current = records.get(address);
            if (current === undefined || current.node !== node || current.epoch !== epoch) {
                return [];
            }
            records.set(address, { ...current, leaseUntil: now() + leaseMs });
            return [address];
        })
    };
};

/** Epoch storage in memory, for tests: it keeps copies and refuses saves from older epochs */
export const createMemoryEpochStorage = (): EpochStorage & { epochOf: (address: string) => number; addresses: (prefix: string) => Promise<string[]> } => {
    const namespaces = new Map<string, { stored: StoredNamespace; epoch: number }>();
    return {
        load: async (address) => {
            const found = namespaces.get(address);
            return found === undefined ? undefined : structuredClone(found.stored);
        },
        save: async (address, stored, epoch) => {
            const found = namespaces.get(address);
            const current = found?.epoch ?? 0;
            if (epoch < current) {
                throw new FencedError(address, epoch, current);
            }
            if (found !== undefined && epoch === current && isResave(stored, found.stored)) return;
            namespaces.set(address, { stored: structuredClone(stored), epoch });
        },
        saveBatch: async (saves) => {
            for (const { address, epoch } of saves) {
                const current = namespaces.get(address)?.epoch ?? 0;
                if (epoch < current) {
                    throw new FencedError(address, epoch, current);
                }
            }
            for (const { address, stored, epoch } of saves) {
                const found = namespaces.get(address);
                if (found !== undefined && epoch === found.epoch && isResave(stored, found.stored)) continue;
                namespaces.set(address, { stored: structuredClone(stored), epoch });
            }
        },
        epochOf: (address) => namespaces.get(address)?.epoch ?? 0,
        //the addresses saved under a prefix, in order
        addresses: async (prefix) => [...namespaces.keys()].filter((address) => address.startsWith(prefix)).sort()
    };
};

export interface ClaimPolicyOptions {
    /** How far back writes count; 10 seconds by default */
    windowMs?: number;
    /** The share of a namespace's writes one other node must send for ownership to move there; 0.8 by default */
    share?: number;
    /** The fewest writes in the window before a move is considered; 20 by default */
    minWrites?: number;
    /** How long after a move another one waits; 30 seconds by default */
    cooldownMs?: number;
    now?: () => number;
}

/**
 * When ownership pays to move (docs/design/statenet-relays.md, "Forward by default, move when it pays"): the owner
 * counts each namespace's writes by the node they came through, and moves ownership to another node only when that
 * node sent at least `share` of at least `minWrites` writes in the window, and not within `cooldownMs` of the last
 * move. Two nodes writing equally never pass the share, so ownership does not bounce between them
 */
export class ClaimPolicy {
    private readonly writes = new Map<string, Array<{ at: number; node: string }>>();
    private readonly lastMove = new Map<string, number>();
    private readonly windowMs: number;
    private readonly share: number;
    private readonly minWrites: number;
    private readonly cooldownMs: number;
    private readonly now: () => number;

    constructor(options: ClaimPolicyOptions = {}) {
        this.windowMs = options.windowMs ?? 10_000;
        this.share = options.share ?? 0.8;
        this.minWrites = options.minWrites ?? 20;
        this.cooldownMs = options.cooldownMs ?? 30_000;
        this.now = options.now ?? Date.now;
    }

    /** Counts a write of a namespace that came through a node */
    record(address: string, node: string): void {
        const at = this.now();
        const list = (this.writes.get(address) ?? []).filter((write) => write.at > at - this.windowMs);
        list.push({ at, node });
        this.writes.set(address, list);
    }

    /** The node ownership should move to, other than `owner`, or undefined */
    moveTo(address: string, owner: string): string | undefined {
        const at = this.now();
        if (at - (this.lastMove.get(address) ?? Number.NEGATIVE_INFINITY) < this.cooldownMs) {
            return undefined;
        }
        const list = (this.writes.get(address) ?? []).filter((write) => write.at > at - this.windowMs);
        if (list.length < this.minWrites) {
            return undefined;
        }
        const counts = new Map<string, number>();
        for (const write of list) {
            counts.set(write.node, (counts.get(write.node) ?? 0) + 1);
        }
        for (const [node, count] of counts) {
            if (node !== owner && count / list.length >= this.share) {
                return node;
            }
        }
        return undefined;
    }

    /** Notes a move, which starts the cooldown and the count afresh */
    moved(address: string): void {
        this.lastMove.set(address, this.now());
        this.writes.delete(address);
    }
}

/**
 * What a write gets: applied (or adjusted) at a revision under an epoch, kept as a request that waits for a decision
 * (docs/design/statenet-requests.md; its id is the change's), or rejected
 */
export type WriteOutcome =
    | { readonly result: "applied" | "adjusted"; readonly revision: number; readonly epoch: number; readonly value?: JsonValue }
    | { readonly result: "requested" | "passed"; readonly epoch: number }
    | { readonly result: "rejected"; readonly reason: string; readonly code?: RejectionCode };

/** A write that waits in a handoff, with the access it came with */
export interface QueuedWrite {
    readonly change: Change;
    readonly access?: Access;
    readonly done: (outcome: WriteOutcome) => void;
}

/** What the old owner gives the new one in a handoff: the revision the namespace is durable at, its epoch, and the writes that arrived meanwhile */
export interface Handoff {
    readonly revision: number;
    readonly epoch: number;
    readonly queued: readonly QueuedWrite[];
}

/**
 * Another owner node as this one reaches it: the `OwnerNode` itself in one process, or its side of a link over the mesh
 * (`@punyts/statenet`'s peer links)
 */
export interface NodePeer {
    /** A write for a namespace, sent on by the node it came through (`via`), as `access` */
    write(address: string, change: Change, via?: string, access?: Access): Promise<WriteOutcome>;
    /** Asks the peer to take the namespace from its owner */
    claim(address: string): Promise<boolean>;
    /** The owner's side of a claim by `to` */
    handoff(address: string, to: string): Promise<Handoff | undefined>;
}

/** The directory's view of a node: a link to it, or undefined when it is gone */
export type NodeLink = (nodeId: string) => NodePeer | undefined;

/**
 * Where the namespaces an owner node orders live: by default a plain authority per namespace over the `EpochStorage`;
 * a host with authorities of its own (an app's logic, its own storage) gives them here. A host fences its own saves:
 * it must refuse to save under an epoch older than the newest the namespace was saved under
 */
export interface NamespaceHost {
    /** The namespace's authority on this node, started (saving under `epoch`) when it is not running; it may be restarted between calls */
    authority(address: string, epoch: number): Promise<Authority>;
    /** This node stopped owning the namespace: close its authority */
    release(address: string): Promise<void> | void;
}

/** Where a namespace is ordered, as `place` finds it */
export type Placement = { readonly here: true; readonly epoch: number } | { readonly here: false; readonly node: string; readonly epoch: number };

export interface OwnerNodeOptions {
    readonly id: string;
    readonly ownership: OwnershipStore;
    /** Where a plain authority keeps its namespace; needed without a `host` */
    readonly storage?: EpochStorage;
    /** The authorities of a host that has its own; plain authorities over `storage` by default */
    readonly host?: NamespaceHost;
    /** The other nodes this one can reach */
    readonly link: NodeLink;
    /** 10 seconds by default; the lease is renewed every third of it */
    readonly leaseMs?: number;
    readonly policy?: ClaimPolicy;
    /** The state of a namespace nothing is stored for (plain authorities) */
    readonly initial?: (address: string) => { [key: string]: JsonValue };
    /**
     * Checks each write to a plain authority against the access it came with, so a write needs the owner or a grant and
     * one that may only request waits as a request (`AuthorityOptions.access`); every write is let in without it
     */
    readonly access?: (address: string) => GrantContext;
    /**
     * How many client changes a plain authority keeps to undo, by address (`AuthorityOptions.history`); none without it.
     * A person's instance keeps the same window here as on the server that runs its app, so undo works through a relay
     */
    readonly history?: (address: string) => number | undefined;
    /** Tells when this node starts or stops owning a namespace, with the epoch */
    readonly onOwner?: (address: string, owning: boolean, epoch: number) => void;
    readonly renewEveryMs?: number;
    /**
     * Lets go of a namespace no write or reader reached for this long and no session is connected to, at a renewal: its
     * authority closes once it is durable, and the next write takes it again. Without it a node keeps every namespace it
     * took until another claims it, so a node that writes many namespaces once (an asset load) keeps them all open
     */
    readonly idleMs?: number;
    /** The clock, for tests */
    readonly now?: () => number;
}

interface Hosted {
    readonly epoch: number;
    /** False while handing off or letting go: writes queue meanwhile */
    ordering: boolean;
    readonly queue: QueuedWrite[];
    /** When a write or a reader last reached it, by the node's clock */
    used: number;
}

/** Plain authorities over epoch storage, one per namespace: the host of an owner node that has none of its own */
function plainHost(storage: EpochStorage, initial: (address: string) => { [key: string]: JsonValue }, access?: (address: string) => GrantContext, history?: (address: string) => number | undefined): NamespaceHost {
    const running = new Map<string, Promise<Authority>>();
    return {
        authority: (address, epoch) => {
            let found = running.get(address);
            if (found === undefined) {
                const kept = history?.(address);
                found = createAuthority({
                    //the sync name of an address, as every client of it says hello: '/' becomes '.', and a dotted name keeps its dots
                    namespace: address.split("/").map((segment) => segment.replace(/[^A-Za-z0-9_.-]+/g, "_")).join("."),
                    storage: { load: () => storage.load(address), save: (_namespace, stored) => storage.save(address, stored, epoch) },
                    initial: initial(address),
                    createParents: true,
                    //the catch-up log is as long as the history, so a client further behind gets a snapshot
                    ...(kept === undefined ? {} : { history: kept, logLength: kept }),
                    ...(access === undefined ? {} : { access: { address, context: () => access(address) } })
                });
                running.set(address, found);
                found.catch(() => running.delete(address));
            }
            return found;
        },
        release: async (address) => {
            const found = running.get(address);
            running.delete(address);
            (await found?.catch(() => undefined))?.close();
        }
    };
}

/**
 * An owner node (docs/design/statenet-relays.md, "One writer at a time, and ownership that moves"). It holds the
 * authority of each namespace it owns and orders its changes; a write for a namespace it does not own goes to the
 * owner. Ownership moves by a claim: the owner stops ordering and queues, waits until the namespace is durable up to its
 * last revision, and hands off the revision, its epoch and the queue; the claimant takes ownership with a
 * compare-and-swap on that epoch, loads the namespace from storage and applies the queue first. An owner whose lease
 * runs out stops at once, and its storage refuses its saves by epoch; another node takes over on the next write.
 * The authorities are the host's (`NamespaceHost`): plain ones by default, or an app server's own
 */
export class OwnerNode implements NodePeer {
    readonly id: string;
    private readonly hosted = new Map<string, Hosted>();
    /** Namespaces this node is taking: writes wait for it */
    private readonly taking = new Map<string, Promise<Hosted | undefined>>();
    /** Where namespaces this node handed off went, until the store says so */
    private readonly movedTo = new Map<string, string>();
    private readonly host: NamespaceHost;
    private readonly leaseMs: number;
    private stopped = false;
    /** One timer renews every hosted namespace's lease in one call, so the store sees one write per interval */
    private renewTimer?: ReturnType<typeof setInterval>;
    private renewing = false;
    private lettingGo = false;
    private readonly now: () => number;
    /** Namespaces a device holds the write token of: never handed off or moved until it ends */
    private readonly pinned = new Set<string>();

    constructor(private readonly options: OwnerNodeOptions) {
        this.id = options.id;
        this.leaseMs = options.leaseMs ?? 10_000;
        this.now = options.now ?? Date.now;
        if (options.host === undefined && options.storage === undefined) {
            throw new Error("An owner node needs a host or an epoch storage");
        }
        this.host = options.host ?? plainHost(options.storage as EpochStorage, (address) => options.initial?.(address) ?? {}, options.access, options.history);
    }

    /** The namespaces this node owns now */
    owned(): string[] {
        return [...this.hosted.keys()];
    }

    /** Whether this node owns a namespace now */
    owns(address: string): boolean {
        return this.hosted.has(address);
    }

    /**
     * Keeps a namespace here while a device holds its write token (docs/design/statenet-write-token.md): no claim takes
     * it and the policy does not move it, until `unpin`
     */
    pin(address: string): void {
        this.pinned.add(address);
    }

    unpin(address: string): void {
        this.pinned.delete(address);
    }

    /** The authority of a namespace this node owns */
    async authorityOf(address: string): Promise<Authority | undefined> {
        const hosted = this.hosted.get(address);
        if (hosted === undefined) return undefined;
        hosted.used = this.now();
        return this.host.authority(address, hosted.epoch);
    }

    /** The epoch this node owns a namespace under, or undefined */
    epochOf(address: string): number | undefined {
        return this.hosted.get(address)?.epoch;
    }

    /**
     * Where a namespace is ordered: here when this node owns it, or takes it because nobody holds it (or its owner
     * lapsed or cannot be reached); otherwise the node that owns it
     */
    async place(address: string, attempt = 0): Promise<Placement> {
        if (this.stopped) {
            throw new Error(`node ${this.id} is stopped`);
        }
        const hosted = this.hosted.get(address) ?? (await this.taking.get(address));
        if (hosted !== undefined && this.hosted.get(address) === hosted) {
            return { here: true, epoch: hosted.epoch };
        }
        const record = await this.options.ownership.get(address);
        const moved = this.movedTo.get(address);
        const owner = moved ?? (record !== undefined && record.leaseUntil > this.now() ? record.node : undefined);
        if (owner !== undefined && owner !== this.id && this.options.link(owner) !== undefined) {
            return { here: false, node: owner, epoch: record?.epoch ?? 0 };
        }
        const taken = await this.take(address);
        if (taken !== undefined) {
            return { here: true, epoch: taken.epoch };
        }
        if (attempt < 2) {
            return this.place(address, attempt + 1);
        }
        throw new Error(`${address} could not be placed`);
    }

    /**
     * A write for a namespace, from a client of this node (`via` is this node) or forwarded by another. Ordered here
     * when this node owns it, queued while it hands off, and passed to the owner otherwise. `access` is the writer's,
     * which the namespace's authority checks when it checks access
     */
    async write(address: string, change: Change, via: string = this.id, access?: Access, attempt = 0): Promise<WriteOutcome> {
        if (this.stopped) {
            return { result: "rejected", reason: `node ${this.id} is stopped`, code: "unavailable" };
        }
        const hosted = this.hosted.get(address) ?? (await this.taking.get(address));
        if (hosted !== undefined && this.hosted.get(address) === hosted) {
            hosted.used = this.now();
            this.options.policy?.record(address, via);
            if (!hosted.ordering) {
                return new Promise((done) => hosted.queue.push({ change, ...(access === undefined ? {} : { access }), done }));
            }
            const outcome = await this.order(address, hosted, change, access);
            this.considerMove(address);
            return outcome;
        }
        const moved = this.movedTo.get(address);
        const record = await this.options.ownership.get(address);
        const owner = moved ?? (record !== undefined && record.leaseUntil > this.now() ? record.node : undefined);
        if (owner !== undefined && owner !== this.id) {
            const peer = this.options.link(owner);
            if (peer !== undefined) {
                report(CATEGORY, "Node %s forwards a write of %s to its owner %s", [this.id, address, owner]);
                return peer.write(address, change, via, access);
            }
        }
        // Nobody owns it, its owner's lease ran out, or its owner is unreachable and lapsed: take it over
        const taken = await this.take(address);
        if (taken === undefined) {
            // another node took it first (two first writes at once): look again, and send it there
            if (attempt < 2 && (await this.options.ownership.get(address))?.node !== record?.node) {
                return this.write(address, change, via, access, attempt + 1);
            }
            report(CATEGORY, "Node %s could not take %s: another node owns it", [this.id, address]);
            return { result: "rejected", reason: `${address} is owned by another node`, code: "unavailable" };
        }
        return this.write(address, change, via, access, attempt);
    }

    /** Asks the owner for the namespace and takes it, as the design's claim; false when it could not */
    async claim(address: string): Promise<boolean> {
        if (this.hosted.has(address)) {
            return true;
        }
        const pending = this.taking.get(address);
        if (pending !== undefined) {
            return (await pending) !== undefined;
        }
        const record = await this.options.ownership.get(address);
        if (record === undefined || record.leaseUntil <= this.now() || record.node === this.id) {
            return (await this.take(address)) !== undefined;
        }
        const peer = this.options.link(record.node);
        if (peer === undefined) {
            report(CATEGORY, "Node %s cannot claim %s: its owner %s cannot be reached", [this.id, address, record.node]);
            return false;
        }
        report(CATEGORY, "Node %s claims %s from %s", [this.id, address, record.node]);
        let handoff: Handoff | undefined;
        const taking = (async () => {
            handoff = await peer.handoff(address, this.id);
            if (handoff === undefined) {
                return undefined;
            }
            return this.hostAt(address, handoff.epoch, handoff);
        })();
        this.taking.set(address, taking);
        try {
            const hosted = await taking;
            if (hosted === undefined && handoff !== undefined) {
                // the compare-and-swap lost: the queued writes go to whoever owns it now
                for (const { change, access, done } of handoff.queued) {
                    void this.write(address, change, this.id, access).then(done);
                }
            }
            return hosted !== undefined;
        }
        finally {
            this.taking.delete(address);
        }
    }

    /**
     * The owner's side of a claim: stops ordering, waits until the namespace is durable up to its last revision, and
     * gives the revision, its epoch and the writes that arrived meanwhile to the claimant. Writes after it go there
     */
    async handoff(address: string, to: string): Promise<Handoff | undefined> {
        const hosted = this.hosted.get(address);
        if (hosted === undefined) {
            return undefined;
        }
        if (this.pinned.has(address)) {
            report(CATEGORY, "Node %s keeps %s: a device holds its write token", [this.id, address]);
            return undefined;
        }
        hosted.ordering = false;
        const start = performance.now();
        const authority = await this.host.authority(address, hosted.epoch);
        await authority.whenDurable();
        await authority.flush();
        const revision = authority.revision();
        this.movedTo.set(address, to);
        await this.release(address, hosted);
        this.options.policy?.moved(address);
        const queued = hosted.queue.splice(0);
        report(CATEGORY, "Node %s handed %s off to %s at revision %s under epoch %s in %s ms, %s writes queued", [this.id, address, to, revision, hosted.epoch, Math.round((performance.now() - start) * 10) / 10, queued.length]);
        return { revision, epoch: hosted.epoch, queued };
    }

    /** Stops: every hosted namespace is released (its lease left to run out, as when a node is lost) */
    async stop(): Promise<void> {
        this.stopped = true;
        if (this.renewTimer !== undefined) {
            clearInterval(this.renewTimer);
            this.renewTimer = undefined;
        }
        await Promise.all([...this.hosted].map(([address, hosted]) => this.release(address, hosted)));
    }

    /** Takes a namespace nobody holds (or whose owner lapsed) and hosts it at the next epoch */
    private async take(address: string): Promise<Hosted | undefined> {
        const existing = this.taking.get(address);
        if (existing !== undefined) {
            return existing;
        }
        const taking = this.hostAt(address, undefined);
        this.taking.set(address, taking);
        try {
            return await taking;
        }
        finally {
            this.taking.delete(address);
        }
    }

    /** Takes ownership (a compare-and-swap on `fromEpoch` for a handoff), starts the authority and starts ordering */
    private async hostAt(address: string, fromEpoch: number | undefined, handoff?: Handoff): Promise<Hosted | undefined> {
        const record = await this.options.ownership.take(address, this.id, this.leaseMs, fromEpoch);
        if (record === undefined) {
            report(CATEGORY, "Node %s lost the race to own %s", [this.id, address]);
            return undefined;
        }
        const start = performance.now();
        const epoch = record.epoch;
        const hosted: Hosted = { epoch, ordering: true, queue: [], used: this.now() };
        this.hosted.set(address, hosted);
        this.movedTo.delete(address);
        try {
            await this.host.authority(address, epoch);
        }
        catch (error) {
            this.hosted.delete(address);
            throw error;
        }
        report(CATEGORY, "Node %s owns %s under epoch %s%s, its authority started in %s ms", [this.id, address, epoch, handoff === undefined ? "" : ` from a handoff at revision ${handoff.revision}`, Math.round((performance.now() - start) * 10) / 10]);
        this.options.onOwner?.(address, true, epoch);
        this.startRenewing();
        // the writes that waited during the handoff land first, in the order they arrived
        for (const { change, access, done } of handoff?.queued ?? []) {
            done(await this.order(address, hosted, change, access));
        }
        return hosted;
    }

    /** Orders one change at the namespace's authority as the writer's access, which applies a resent change once */
    private async order(address: string, hosted: Hosted, change: Change, access?: Access): Promise<WriteOutcome> {
        const authority = await this.host.authority(address, hosted.epoch);
        const ack = await authority.order(change, { clientId: `node:${this.id}`, ...(access === undefined ? {} : { access }) });
        switch (ack.result) {
            case "rejected":
                return { result: "rejected", reason: ack.reason ?? "rejected", ...(ack.code === undefined ? {} : { code: ack.code }) };
            case "requested":
            case "passed":
                return { result: ack.result, epoch: hosted.epoch };
            default:
                return { result: ack.result, revision: ack.revision ?? 0, epoch: hosted.epoch, ...(ack.value === undefined ? {} : { value: ack.value }) };
        }
    }

    /** Starts the node's renewal timer once */
    private startRenewing(): void {
        if (this.renewTimer !== undefined || this.stopped) {
            return;
        }
        this.renewTimer = setInterval(() => void this.renewAll(), this.options.renewEveryMs ?? Math.max(10, this.leaseMs / 3));
        (this.renewTimer as { unref?: () => void }).unref?.();
    }

    /** Renews every hosted lease in one call; a namespace the store no longer gives this node is released. A tick that finds the last renewal still running is skipped */
    private async renewAll(): Promise<void> {
        if (this.renewing || this.hosted.size === 0) {
            return;
        }
        this.renewing = true;
        const held = [...this.hosted];
        try {
            const still = new Set(await this.options.ownership.renew(this.id, held.map(([address, hosted]) => ({ address, epoch: hosted.epoch })), this.leaseMs));
            for (const [address, hosted] of held) {
                if (!still.has(address) && this.hosted.get(address) === hosted) {
                    // lost ownership: stop ordering at once
                    report(CATEGORY, "Node %s lost its lease of %s under epoch %s", [this.id, address, hosted.epoch]);
                    void this.release(address, hosted);
                }
            }
        }
        catch {
            // the store is unreachable: the next tick tries again, and the leases run out if it stays so
        }
        finally {
            this.renewing = false;
        }
        this.letGoIdle();
    }

    /** Lets go of the namespaces idle for `idleMs`, one at a time so a node with thousands closes them without a burst */
    private letGoIdle(): void {
        const idleMs = this.options.idleMs;
        if (idleMs === undefined || this.lettingGo || this.stopped) {
            return;
        }
        const before = this.now() - idleMs;
        const idle = [...this.hosted].filter(([address, hosted]) => hosted.used <= before && hosted.ordering && !this.pinned.has(address));
        if (idle.length === 0) {
            return;
        }
        this.lettingGo = true;
        void (async () => {
            let count = 0;
            for (const [address, hosted] of idle) {
                if (this.stopped) break;
                if (await this.letGo(address, hosted).catch(() => false)) count++;
            }
            if (count > 0) report(CATEGORY, "Node %s let go of %s idle namespaces", [this.id, count]);
        })().finally(() => {
            this.lettingGo = false;
        });
    }

    /**
     * Lets go of one idle namespace: stops ordering, waits until it is durable, and closes its authority, unless a write,
     * a reader or a session reached it meanwhile, when it orders again. True when it let go
     */
    private async letGo(address: string, hosted: Hosted): Promise<boolean> {
        if (this.hosted.get(address) !== hosted || !hosted.ordering || this.pinned.has(address)) {
            return false;
        }
        const used = hosted.used;
        const authority = await this.host.authority(address, hosted.epoch);
        if (authority.sessions() > 0) {
            return false;
        }
        hosted.ordering = false;
        try {
            await authority.whenDurable();
            await authority.flush();
        }
        catch (error) {
            this.resume(address, hosted);
            throw error;
        }
        if (this.hosted.get(address) !== hosted || hosted.used !== used || hosted.queue.length > 0 || authority.sessions() > 0 || this.pinned.has(address)) {
            this.resume(address, hosted);
            return false;
        }
        await this.release(address, hosted);
        return true;
    }

    /** Orders again after a let-go that did not happen, the writes that queued meanwhile first */
    private resume(address: string, hosted: Hosted): void {
        hosted.ordering = true;
        for (const { change, access, done } of hosted.queue.splice(0)) {
            void this.order(address, hosted, change, access).then(done);
        }
    }

    private async release(address: string, hosted: Hosted): Promise<void> {
        if (this.hosted.get(address) !== hosted) {
            return;
        }
        this.hosted.delete(address);
        report(CATEGORY, "Node %s released %s under epoch %s", [this.id, address, hosted.epoch]);
        await this.host.release(address);
        this.options.onOwner?.(address, false, hosted.epoch);
    }

    /** Moves ownership to the node that sends most of the writes, when the policy says it pays */
    private considerMove(address: string): void {
        const to = this.options.policy?.moveTo(address, this.id);
        if (to === undefined || this.pinned.has(address)) {
            return;
        }
        const peer = this.options.link(to);
        if (peer !== undefined) {
            report(CATEGORY, "Node %s asks %s to claim %s: it sends most of the writes", [this.id, to, address]);
            void peer.claim(address);
        }
    }
}
