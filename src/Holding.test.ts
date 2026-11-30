import { describe, expect, it } from "vitest";
import { createStore } from "@punyts/state";
import { createStoreBridge } from "./Bridge.js";
import { createSyncClient } from "./Client.js";
import { createTokenDevice, TokenRefusedError } from "./Holding.js";
import type { TokenDevice } from "./Holding.js";
import { createMemoryLocalStore } from "./LocalStore.js";
import type { TokenBatch, TokenDeviceMessage, TokenNodeMessage, TokenScopeEntry, WriteTokenClaims } from "./Messages.js";
import type { SyncTransport, TransportHandlers } from "./Transport.js";
import { createSyncWire } from "./Wire.js";
import { createDeviceKey, toBase64Url } from "./WriteToken.js";
import type { DeviceKey } from "./WriteToken.js";

const ADDRESS = "alice/apps/notes";
const START = 1_800_000_000_000;
const WHOLE: TokenScopeEntry[] = [{ address: ADDRESS, pattern: "$" }];

const settle = async () => {
    for (let round = 0; round < 10; round++) {
        await new Promise((done) => setTimeout(done, 0));
    }
};

/**
 * A node that grants every take of Alice's notes (held whole at revision 3, with its state), accepts every stream, and
 * records what it was sent. Its tokens are not signed: the device reads its claims and leaves the signature to the node.
 * `stale` answers a stream with nothing durable; `fence` answers a return as fenced
 */
const fakeNode = (options: { refuse?: boolean; forgot?: boolean; stale?: boolean; fence?: boolean } = {}) => {
    const sent: TokenDeviceMessage[] = [];
    const saved: TokenBatch[] = [];
    let device: TokenDevice | undefined;
    const tokenOf = (key: string, scope: TokenScopeEntry[]): string => {
        const claims: WriteTokenClaims = { id: "t1", node: "n1", owner: "alice", scope, device: key, subject: "alice", epoch: 1, issued: START, until: START + 300_000, offline: false };
        return `${toBase64Url(new TextEncoder().encode(JSON.stringify(claims)))}.signature`;
    };
    const answer = (message: TokenDeviceMessage): TokenNodeMessage => {
        if (message.type === "token-take") {
            if (options.refuse === true) {
                return { type: "token-refused", rid: message.rid, code: "held", reason: "token t0 covers part of it" };
            }
            const whole = message.scope.some((entry) => entry.pattern === "$");
            return { type: "token-granted", rid: message.rid, token: tokenOf(message.key, message.scope), namespaces: [whole ? { address: ADDRESS, revision: 3, state: { data: { notes: { n0: "Old" } } } } : { address: ADDRESS }] };
        }
        if (options.forgot === true) {
            // a node that restarted: it knows no token, and keeps a return as requests
            const requested = (message.batches ?? []).flatMap((batch) => batch.changes.map((change) => change.id));
            return message.type === "token-return" ? { type: "token-fenced", rid: message.rid, id: "t1", requested } : { type: "token-refused", rid: message.rid, code: "unknown", reason: "the node knows no such token" };
        }
        if (options.fence === true && message.type === "token-return") {
            return { type: "token-fenced", rid: message.rid, id: "t1", requested: [] };
        }
        saved.push(...(message.batches ?? []));
        const durable = (message.batches ?? []).map((batch) => ({ address: batch.address, revision: options.stale === true ? 3 : batch.changes.at(-1)?.revision ?? 0 }));
        if (message.type === "token-renew") {
            return { type: "token-renewed", rid: message.rid, token: message.token };
        }
        return message.type === "token-stream" ? { type: "token-accepted", rid: message.rid, durable } : { type: "token-returned", rid: message.rid, durable };
    };
    return {
        sent,
        saved,
        attach: (attached: TokenDevice) => {
            device = attached;
            attached.connect((message) => {
                sent.push(message);
                queueMicrotask(() => device?.receive(answer(message)));
            });
        }
    };
};

/** A transport to the node that records what its clients send, and answers each hello with `answer` */
const nodeTransport = (answer?: (handlers: TransportHandlers) => void) => {
    const sent: Array<string | Uint8Array> = [];
    const transport: SyncTransport = {
        connect: (handlers) => {
            queueMicrotask(handlers.onOpen);
            return {
                send: (data) => {
                    sent.push(data);
                    answer?.(handlers);
                },
                close: () => undefined
            };
        }
    };
    return { sent, transport };
};

const deviceOf = (key: DeviceKey, localStore = createMemoryLocalStore()) => createTokenDevice({ key, localStore, heartbeatMs: 60_000, now: () => START, subject: "alice" });

describe("a device's write tokens", () => {
    it("should take a token, order changes itself, stream them to the node and give the token back", async () => {
        // Arrange
        const key = await createDeviceKey();
        const node = fakeNode();
        const device = deviceOf(key);
        node.attach(device);
        const held = await device.take({ scope: WHOLE });

        // Act
        const ordered = held.order(ADDRESS, { id: "c1", path: "$.data.notes.n1", op: "set", value: "Hello" });
        await settle();
        const durable = held.durable(ADDRESS);
        const end = await held.return();

        // Assert
        expect(ordered.revision).toBe(4);
        expect(held.state(ADDRESS)).toEqual({ data: { notes: { n0: "Old", n1: "Hello" } } });
        expect(durable).toBe(4);
        expect(node.saved.map((batch) => batch.changes.map((change) => change.id))).toEqual([["c1"]]);
        expect(node.sent[0]?.type).toBe("token-take");
        expect(node.sent.map((message) => message.type)).toContain("token-stream");
        expect(node.sent.at(-1)?.type).toBe("token-return");
        expect(end).toEqual({ result: "returned" });
        expect(device.tokens()).toEqual([]);
        device.close();
    });

    it("should give the token back without what it ordered in the same task when discarded", async () => {
        // Arrange
        const key = await createDeviceKey();
        const node = fakeNode();
        const device = deviceOf(key);
        node.attach(device);
        const held = await device.take({ scope: WHOLE });

        // Act
        held.order(ADDRESS, { id: "c1", path: "$.data.notes.n1", op: "set", value: "Hello" });
        const end = await held.discard();
        await settle();

        // Assert
        expect(end).toEqual({ result: "returned" });
        expect(node.saved).toEqual([]);
        expect(node.sent.map((message) => message.type)).toEqual(["token-take", "token-return"]);
        device.close();
    });

    it("should keep ordering while offline, keep what it ordered across a reload, and send it when connected again", async () => {
        // Arrange: the device took the token, then lost its link
        const key = await createDeviceKey();
        const localStore = createMemoryLocalStore();
        const first = deviceOf(key, localStore);
        fakeNode().attach(first);
        const held = await first.take({ scope: WHOLE, offline: true });
        first.disconnect();

        // Act
        held.order(ADDRESS, { id: "c1", path: "$.data.notes.n1", op: "set", value: "One" });
        held.order(ADDRESS, { id: "c2", path: "$.data.notes.n2", op: "set", value: "Two" });
        await settle();
        first.close();
        const reloaded = deviceOf(key, localStore);
        const restored = reloaded.tokens()[0];
        const unsentBefore = restored?.unsent();
        const node = fakeNode();
        node.attach(reloaded);
        await settle();

        // Assert
        expect(unsentBefore).toBe(2);
        expect(restored?.revision(ADDRESS)).toBe(5);
        expect(node.saved.flatMap((batch) => batch.changes.map((change) => [change.id, change.revision]))).toEqual([["c1", 4], ["c2", 5]]);
        expect(restored?.durable(ADDRESS)).toBe(5);
        expect(restored?.unsent()).toBe(0);
        reloaded.close();
    });

    it("should let a sync client write a namespace held whole through the token's transport", async () => {
        // Arrange
        const key = await createDeviceKey();
        const node = fakeNode();
        const device = deviceOf(key);
        node.attach(device);
        const held = await device.take({ scope: WHOLE });
        const store = createStore<any>({});
        const client = createSyncClient({ namespace: "alice.notes", bridge: createStoreBridge(store), transport: held.transport(ADDRESS), clientId: "tab" });
        client.start();
        await settle();

        // Act
        store.set("$.data.notes.n1", "From the tab");
        await settle();

        // Assert
        expect(store.get("$.data.notes.n0")).toBe("Old");
        expect(held.state(ADDRESS)).toMatchObject({ data: { notes: { n1: "From the tab" } } });
        expect(node.saved.flatMap((batch) => batch.changes.map((change) => change.path))).toEqual(["$.data.notes.n1"]);
        client.stop();
        device.close();
    });

    it("should order only changes in its patterns of a namespace it holds in part, and connect its clients to the node", async () => {
        // Arrange
        const key = await createDeviceKey();
        const node = fakeNode();
        const device = deviceOf(key);
        node.attach(device);
        const held = await device.take({ scope: [{ address: ADDRESS, pattern: "$.data.drafts.**" }] });
        const toNode = nodeTransport();

        // Act
        const ordered = held.order(ADDRESS, { id: "d1", path: "$.data.drafts.d1", op: "set", value: "Draft" });
        const outside = () => held.order(ADDRESS, { id: "n1", path: "$.data.notes.n1", op: "set", value: "Note" });
        held.transport(ADDRESS, toNode.transport).connect({ onOpen: () => undefined, onMessage: () => undefined, onClose: () => undefined }).send("hello");
        await settle();

        // Assert
        expect(ordered.revision).toBe(1);
        expect(outside).toThrow();
        expect(held.state(ADDRESS)).toBeUndefined();
        expect(held.durable(ADDRESS)).toBe(1);
        expect(toNode.sent).toEqual(["hello"]);
        expect(node.saved.flatMap((batch) => batch.changes.map((change) => [change.id, change.revision]))).toEqual([["d1", 1]]);
        device.close();
    });

    it("should order a change the node forwarded from another writer", async () => {
        // Arrange
        const key = await createDeviceKey();
        const node = fakeNode();
        const device = deviceOf(key);
        node.attach(device);
        const held = await device.take({ scope: WHOLE });

        // Act: another writer's change, which the node checked
        device.receive({ type: "token-forward", id: held.id, address: ADDRESS, change: { id: "o1", path: "$.data.notes.n9", op: "set", value: "Other", base: 3 } });
        await settle();

        // Assert
        expect(held.state(ADDRESS)).toMatchObject({ data: { notes: { n9: "Other" } } });
        expect(node.saved.flatMap((batch) => batch.changes.map((change) => change.id))).toEqual(["o1"]);
        device.close();
    });

    it("should stream once and wait for the next heartbeat when the node saved nothing new", async () => {
        // Arrange: a node that answers every stream with what was durable before
        const key = await createDeviceKey();
        const node = fakeNode({ stale: true });
        const device = deviceOf(key);
        node.attach(device);
        const held = await device.take({ scope: WHOLE });

        // Act
        held.order(ADDRESS, { id: "c1", path: "$.data.notes.n1", op: "set", value: "One" });
        await settle();
        await settle();

        // Assert
        expect(node.sent.filter((message) => message.type === "token-stream")).toHaveLength(1);
        expect(held.unsent()).toBe(1);
        device.close();
    });

    it("should welcome a client from a snapshot of the node once its token was fenced", async () => {
        // Arrange: a token the node fences, and a client that was at the device's revision
        const key = await createDeviceKey();
        const device = deviceOf(key);
        fakeNode({ fence: true }).attach(device);
        const held = await device.take({ scope: WHOLE });
        held.order(ADDRESS, { id: "c1", path: "$.data.notes.n1", op: "set", value: "One" });
        device.receive({ type: "token-fenced", id: held.id, requested: [] });
        await held.ended();
        const welcome = createSyncWire().write({ type: "welcome", namespace: "alice.notes", revision: 1, snapshot: {} });
        const toNode = nodeTransport((handlers) => handlers.onMessage(welcome));
        const transport = held.transport(ADDRESS, toNode.transport);
        const handlers: TransportHandlers = { onOpen: () => undefined, onMessage: () => undefined, onClose: () => undefined };
        const hello = JSON.stringify({ type: "hello", namespace: "alice.notes", revision: 4, clientId: "tab", protocol: 4 });

        // Act
        transport.connect(handlers).send(hello);
        transport.connect(handlers).send(hello);

        // Assert
        expect(toNode.sent.map((data) => JSON.parse(data as string).revision)).toEqual([0, 4]);
        device.close();
    });

    it("should give back what it ordered, to be kept as requests, when the node no longer knows its token", async () => {
        // Arrange: the token was taken, then the node restarted while the device was away
        const key = await createDeviceKey();
        const localStore = createMemoryLocalStore();
        const first = deviceOf(key, localStore);
        fakeNode().attach(first);
        const held = await first.take({ scope: WHOLE, offline: true, grant: "the-grant" });
        first.disconnect();
        held.order(ADDRESS, { id: "c1", path: "$.data.notes.n1", op: "set", value: "One" });
        await settle();
        first.close();
        const reloaded = deviceOf(key, localStore);
        const restored = reloaded.tokens()[0];
        const node = fakeNode({ forgot: true });

        // Act
        node.attach(reloaded);
        const end = await restored?.ended();

        // Assert
        expect(end).toEqual({ result: "fenced", requested: ["c1"] });
        expect(node.sent.find((message) => message.type === "token-return")).toMatchObject({ grant: "the-grant", batches: [{ address: ADDRESS }] });
        expect(reloaded.tokens()).toEqual([]);
        reloaded.close();
    });

    it("should throw the node's refusal of a take", async () => {
        // Arrange
        const key = await createDeviceKey();
        const device = deviceOf(key);
        fakeNode({ refuse: true }).attach(device);

        // Act
        const taking = device.take({ scope: WHOLE });

        // Assert
        await expect(taking).rejects.toBeInstanceOf(TokenRefusedError);
        await expect(taking).rejects.toMatchObject({ code: "held" });
        device.close();
    });
});
