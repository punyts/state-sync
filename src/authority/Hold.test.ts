import { describe, expect, it } from "vitest";
import { connectJson } from "../__fixtures__/Wired.js";
import type { AckMessage, SyncMessage } from "../Messages.js";
import { createAuthority } from "./Authority.js";
import type { AuthorityHold } from "./Authority.js";
import { generateGrantKey, signGrant } from "./Grants.js";
import type { GrantKey } from "./Grants.js";
import { createMemoryNamespaceStorage } from "./NamespaceStorage.js";

const ADDRESS = "alice/apps/notes";
const NAMESPACE = "alice.notes";
const START = 1_800_000_000_000;

const hello = (clientId: string) => JSON.stringify({ type: "hello", namespace: NAMESPACE, revision: 0, clientId, protocol: 4 });
const change = (id: string, path: string, value: unknown, base = 0) => JSON.stringify({ type: "change", change: { id, path, op: "set", value, base } });

const setup = async (extra: { maxUnsaved?: number; secret?: string[] } = {}) => {
    const alice = generateGrantKey();
    const directory = new Map<string, GrantKey>([["alice-1", { ownerId: "alice", publicKey: alice.publicKey }]]);
    const storage = createMemoryNamespaceStorage();
    const authority = await createAuthority({
        namespace: NAMESPACE,
        storage,
        initial: { data: { notes: {} } },
        access: { address: ADDRESS, context: () => ({ keyOf: (kid) => directory.get(kid), now: START }) },
        requests: { now: () => START },
        ...extra
    });
    const join = (subject: string, grant?: string) => {
        const received: SyncMessage[] = [];
        const session = connectJson(authority, (message) => received.push(message), () => undefined, grant === undefined ? { subject } : { subject, grants: [grant] });
        session.receive(hello(`client-${subject}`));
        const of = <T extends SyncMessage["type"]>(type: T) => received.filter((message): message is Extract<SyncMessage, { type: T }> => message.type === type);
        return { session, of };
    };
    const grant = (rights: ("read" | "write" | "request")[]) =>
        signGrant({ kid: "alice-1", issuer: "alice", subject: "bob", owner: "alice", pattern: "$.apps.notes.data", rights, issued: START, expires: START + 86_400_000 }, alice.privateKey);
    return { authority, storage, join, grant };
};

const settle = () => new Promise((done) => setTimeout(done, 0));

describe("a held authority", () => {
    it("should send a client's change to the holder and answer it with the revision the holder ordered it at", async () => {
        // Arrange: the holder orders what it is sent at the next revision
        const { authority, join } = await setup();
        const owner = join("alice");
        const watcher = join("carol-owner-tab");
        const hold: AuthorityHold = {
            divert: async (diverted) => {
                const revision = authority.accept([{ ...diverted, revision: authority.revision() + 1 }]);
                return { id: diverted.id, result: "applied", revision };
            }
        };
        authority.hold(hold);

        // Act
        owner.session.receive(change("c1", "$.data.notes.n1", "Hello"));
        await settle();

        // Assert
        expect(authority.held()).toBe(true);
        expect(owner.of("ack")).toEqual([expect.objectContaining({ id: "c1", result: "applied", revision: 1 })]);
        expect(authority.get("$.data.notes.n1")).toBe("Hello");
        expect(watcher.of("changes").flatMap((message) => message.changes)).toEqual([expect.objectContaining({ id: "c1", revision: 1 })]);
    });

    it("should refuse a submit, server writes and approvals while held, and save only through heldSave", async () => {
        // Arrange
        const { authority, storage, join, grant } = await setup();
        const bob = join("bob", grant(["read", "request"]));
        bob.session.receive(change("r1", "$.data.notes.n1", "Asked"));
        await settle();
        authority.hold({ divert: async (diverted) => ({ id: diverted.id, result: "rejected", code: "unavailable" }) });
        authority.accept([{ id: "d1", path: "$.data.notes.n2", op: "set", value: "Device", base: 0, revision: 1 }]);

        // Act
        const submitted = authority.submit({ id: "s1", path: "$.data.notes.n3", op: "set", value: "x", base: 0 }, { clientId: "server", access: { subject: "alice" } });
        const approved = authority.decide({ id: "r1", action: "approve" }, { subject: "alice" });
        const writing = () => authority.write({ path: "$.data.notes.n4", op: "set", value: "x" });
        await authority.flush();
        const before = await storage.load(NAMESPACE);
        const save = authority.heldSave();
        await storage.save(NAMESPACE, save.stored);
        save.landed();

        // Assert
        expect(submitted).toMatchObject({ result: "rejected", code: "unavailable" });
        expect(approved).toMatchObject({ ok: false, code: "held" });
        expect(writing).toThrow();
        expect(before?.revision ?? 0).toBe(0);
        expect(save.stored.revision).toBe(1);
        expect(authority.durable()).toBe(1);
    });

    it("should apply nothing of accepted changes that leave a gap", async () => {
        // Arrange
        const { authority } = await setup();
        authority.hold({ divert: async (diverted) => ({ id: diverted.id, result: "rejected" }) });

        // Act
        const accepting = () =>
            authority.accept([
                { id: "d1", path: "$.data.notes.n1", op: "set", value: "One", base: 0, revision: 1 },
                { id: "d2", path: "$.data.notes.n2", op: "set", value: "Two", base: 0, revision: 3 }
            ]);

        // Assert
        expect(accepting).toThrow();
        expect(authority.revision()).toBe(0);
        expect(authority.get("$.data.notes.n1")).toBeUndefined();
    });

    it("should keep a change ordered as a request as a request, by the access that sent it", async () => {
        // Arrange
        const { authority, grant } = await setup();
        const hold: AuthorityHold = { divert: async (diverted) => ({ id: diverted.id, result: "rejected" }) };
        authority.hold(hold);
        authority.release(hold);

        // Act
        const ack: Omit<AckMessage, "type"> = await authority.order({ id: "f1", path: "$.data.notes.n1", op: "set", value: "Late", base: 0 }, { clientId: "token:t1", access: { subject: "bob", grants: [grant(["read", "write"])] } }, { asRequest: true });

        // Assert
        expect(ack).toMatchObject({ id: "f1", result: "requested" });
        expect(authority.requests()).toEqual([expect.objectContaining({ change: expect.objectContaining({ id: "f1" }), by: "bob", status: "pending" })]);
        expect(authority.get("$.data.notes.n1")).toBeUndefined();
    });

    it("should apply none of accepted changes when one is at a secret path or has no parent", async () => {
        // Arrange
        const { authority } = await setup({ secret: ["$.data.pin"] });
        authority.hold({ divert: async (diverted) => ({ id: diverted.id, result: "rejected" }) });
        const first = { id: "d1", path: "$.data.notes.n1", op: "set" as const, value: "One", base: 0, revision: 1 };

        // Act
        const secret = authority.check([first, { id: "d2", path: "$.data.pin", op: "set", value: "1234", base: 0, revision: 2 }]);
        const orphan = () => authority.accept([first, { id: "d3", path: "$.missing.x", op: "set", value: "Two", base: 0, revision: 2 }]);

        // Assert
        expect(secret).toContain("$.data.pin");
        expect(orphan).toThrow();
        expect(authority.revision()).toBe(0);
        expect(authority.get("$.data.notes.n1")).toBeUndefined();
    });

    it("should run server logic on a client's change before it goes to the holder, and count it while it waits", async () => {
        // Arrange: a holder that never answers, room for one unsaved change, and logic that refuses titles
        const { authority, join } = await setup({ maxUnsaved: 1 });
        const diverted: string[] = [];
        authority.hold({ divert: (change) => {
            diverted.push(change.id);
            return new Promise(() => undefined);
        } });
        authority.onChange("$.data.title", () => ({ result: "reject", reason: "no titles" }));
        const owner = join("alice");

        // Act
        owner.session.receive(change("t1", "$.data.title", "Refused"));
        owner.session.receive(change("c1", "$.data.notes.n1", "Waits"));
        owner.session.receive(change("c2", "$.data.notes.n2", "Too many"));
        await settle();

        // Assert
        expect(diverted).toEqual(["c1"]);
        expect(owner.of("ack")).toEqual([
            expect.objectContaining({ id: "t1", result: "rejected", code: "logic" }),
            expect.objectContaining({ id: "c2", result: "rejected", code: "unsaved" })
        ]);
    });

    it("should keep ordering what a part hold leaves, send what touches the part to its holder, and fold the holder's changes in", async () => {
        // Arrange: a device holds the drafts
        const { authority, join } = await setup();
        const diverted: string[] = [];
        const hold: AuthorityHold = {
            patterns: [{ source: "$.data.drafts", steps: [{ kind: "literal", text: "data" }, { kind: "literal", text: "drafts" }] }],
            divert: (change) => {
                diverted.push(change.path);
                return new Promise(() => undefined);
            }
        };
        authority.hold(hold);
        const owner = join("alice");

        // Act
        owner.session.receive(change("c1", "$.data.notes.n1", "At the node"));
        owner.session.receive(change("c2", "$.data", { replaced: true }));
        owner.session.receive(change("c3", "$.data.drafts.d9", "Inside"));
        await settle();
        const folded = authority.fold(hold, [
            { id: "d0", path: "$.data.drafts", op: "set", value: {}, base: 0 },
            { id: "d1", path: "$.data.drafts.d1", op: "set", value: "Draft", base: 0 }
        ]);
        const outside = () => authority.fold(hold, [{ id: "d2", path: "$.data.notes.n2", op: "set", value: "No", base: 0 }]);
        const serverInside = () => authority.write({ path: "$.data.drafts.d3", op: "set", value: "No" });
        const serverBeside = authority.write({ path: "$.title", op: "set", value: "Notes" });

        // Assert
        expect(authority.held()).toBe(false);
        expect(diverted).toEqual(["$.data", "$.data.drafts.d9"]);
        expect(owner.of("ack")).toEqual([expect.objectContaining({ id: "c1", result: "applied", revision: 1 })]);
        expect(folded).toEqual([2, 3]);
        expect(outside).toThrow();
        expect(serverInside).toThrow();
        expect(serverBeside).toBe(4);
        expect(authority.get("$.data")).toEqual({ notes: { n1: "At the node" }, drafts: { d1: "Draft" } });
    });
});
