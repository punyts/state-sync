import { describe, expect, it } from "vitest";
import { connectJson } from "../__fixtures__/Wired.js";
import type { SyncMessage } from "../Messages.js";
import { createAuthority, type AuthorityOptions } from "./Authority.js";
import { actorOf, generateGrantKey, signGrant } from "./Grants.js";
import type { Access, GrantKey, GrantRight } from "./Grants.js";
import { createMemoryNamespaceStorage } from "./NamespaceStorage.js";

const ADDRESS = "alice/apps/notes";
const NAMESPACE = "alice.notes";
const START = 1_800_000_000_000;
const DAY = 24 * 3_600_000;

const hello = (clientId: string) => JSON.stringify({ type: "hello", namespace: NAMESPACE, revision: 0, clientId, protocol: 4 });
const change = (id: string, path: string, value: unknown, extra: object = {}) => JSON.stringify({ type: "change", change: { id, path, op: "set", value, base: 0, ...extra } });

/** Alice's authority with access checked, and sessions that record what they are sent */
const setup = async (options: Partial<AuthorityOptions> = {}) => {
    const alice = generateGrantKey();
    const directory = new Map<string, GrantKey>([["alice-1", { ownerId: "alice", publicKey: alice.publicKey }]]);
    const storage = createMemoryNamespaceStorage();
    const authority = await createAuthority({
        namespace: NAMESPACE,
        storage,
        initial: { data: { notes: {} } },
        access: { address: ADDRESS, context: () => ({ keyOf: (kid) => directory.get(kid), now: START }) },
        requests: { now: () => START },
        ...options
    });
    const grantOf = (rights: GrantRight[]) =>
        signGrant({ kid: "alice-1", issuer: "alice", subject: "bob", owner: "alice", pattern: "$.apps.notes.data", rights, issued: START, expires: START + 30 * DAY }, alice.privateKey);
    const join = (access: Access) => {
        const received: SyncMessage[] = [];
        const session = connectJson(authority, (message) => received.push(message), () => undefined, access);
        session.receive(hello(`client-${access.agent ?? access.subject}`));
        return { session, received };
    };
    return { authority, storage, grantOf, join };
};

describe("actor", () => {
    it("should name the agent when an agent acts, else the subject, and nobody without access", () => {
        // Arrange
        const person: Access = { subject: "1000000007" };
        const agent: Access = { subject: "1000000007", agent: "agent-3" };

        // Act
        const actors = [actorOf(person), actorOf(agent), actorOf(undefined)];

        // Assert
        expect(actors).toEqual(["1000000007", "agent-3", undefined]);
    });

    it("should log a session's change as by its subject, push it with the actor and save it", async () => {
        // Arrange
        const { authority, storage, join } = await setup();
        const alice = join({ subject: "alice" });
        const other = join({ subject: "alice", agent: "agent-3" });

        // Act
        alice.session.receive(change("c1", "$.data.notes.n1", "Hello"));
        await authority.flush();

        // Assert
        expect(authority.changesSince(0)).toEqual([expect.objectContaining({ id: "c1", revision: 1, actor: "alice" })]);
        expect(other.received.find((message) => message.type === "changes")).toMatchObject({ changes: [{ id: "c1", actor: "alice" }] });
        expect((await storage.load(NAMESPACE))?.log).toEqual([expect.objectContaining({ id: "c1", actor: "alice" })]);
    });

    it("should log an agent session's change as by the agent", async () => {
        // Arrange
        const { authority, join } = await setup();
        const agent = join({ subject: "alice", agent: "agent-3" });

        // Act
        agent.session.receive(change("c1", "$.data.notes.n1", "Drafted"));

        // Assert
        expect(authority.changesSince(0)).toEqual([expect.objectContaining({ id: "c1", actor: "agent-3" })]);
    });

    it("should never take the actor a client names: the wire has no place for it, and a handed change with one is refused", async () => {
        // Arrange
        const { authority, join } = await setup();
        const alice = join({ subject: "alice" });

        // Act
        alice.session.receive(change("c1", "$.data.notes.n1", "Hello", { actor: "someone-else" }));
        const ordered = await authority.order({ id: "c2", path: "$.data.notes.n2", op: "set", value: 1, base: 0, actor: "someone-else" } as never, { clientId: "node", access: { subject: "alice" } });

        // Assert
        expect(ordered).toMatchObject({ result: "rejected", code: "invalid" });
        expect(authority.changesSince(0)).toEqual([expect.objectContaining({ id: "c1", actor: "alice" })]);
    });

    it("should name the requester, not the approver, as the actor of an approved request", async () => {
        // Arrange
        const { authority, grantOf, join } = await setup();
        const bob = join({ subject: "bob", grants: [grantOf(["read", "request"])] });
        const alice = join({ subject: "alice", agent: "agent-3" });
        bob.session.receive(change("r1", "$.data.notes.n1", "Please"));

        // Act
        alice.session.receive(JSON.stringify({ type: "approve", id: "r1" }));

        // Assert
        expect(authority.requests()).toEqual([expect.objectContaining({ by: "bob", actor: "bob", status: "approved", decidedBy: "alice" })]);
        expect(authority.changesSince(0)).toEqual([expect.objectContaining({ id: "r1", actor: "bob" })]);
    });

    it("should name the actor a server write gives, and none for the node's own logic", async () => {
        // Arrange
        const { authority } = await setup();

        // Act
        authority.write({ path: "$.data.notes.n1", op: "set", value: "For a person", actor: "1000000007" });
        authority.write({ path: "$.data.notes.n2", op: "set", value: "Derived" });

        // Assert
        const [forPerson, own] = authority.changesSince(0) ?? [];
        expect(forPerson).toMatchObject({ path: "$.data.notes.n1", actor: "1000000007" });
        expect(own).not.toHaveProperty("actor");
    });

    it("should name the session that undid or redid a change as the actor of the write back", async () => {
        // Arrange
        const { authority, join } = await setup({ history: 5 });
        const alice = join({ subject: "alice" });
        const agent = join({ subject: "alice", agent: "agent-3" });
        alice.session.receive(change("c1", "$.data.notes.n1", "Hello"));

        // Act
        agent.session.receive(JSON.stringify({ type: "undo" }));
        alice.session.receive(JSON.stringify({ type: "redo" }));

        // Assert
        expect(authority.changesSince(0)?.map((logged) => logged.actor)).toEqual(["alice", "agent-3", "alice"]);
    });

    it("should log a device's accepted changes as by the actor its node set, and check them without one", async () => {
        // Arrange
        const { authority } = await setup();
        const hold = { divert: () => Promise.resolve({ id: "", result: "rejected" as const }) };
        authority.hold(hold);

        // Act
        authority.accept([{ id: "d1", path: "$.data.notes.n1", op: "set", value: "Offline", base: 0, revision: 1, actor: "1000000007" }]);
        const sent = authority.check([{ id: "d2", path: "$.data.notes.n2", op: "set", value: 1, base: 1, revision: 2, actor: "forged" }]);
        authority.accept([{ id: "d2", path: "$.data.notes.n2", op: "set", value: 1, base: 1, revision: 2 }]);

        // Assert
        expect(sent).toBeUndefined();
        expect(authority.changesSince(0)?.map((logged) => logged.actor)).toEqual(["1000000007", undefined]);
    });
});
