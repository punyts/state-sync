import { afterEach, describe, expect, it } from "vitest";
import { createStore, type Store } from "@punyts/state";
import { createStoreBridge } from "../Bridge.js";
import { BYTE_REF_KEY, bytesOfText, encodeBase64Url, isByteRef, isBytePath } from "../Bytes.js";
import { createSyncClient, type SyncClient } from "../Client.js";
import { createInProcessTransport, settle } from "../__fixtures__/InProcessTransport.js";
import { createAuthority, type Authority } from "./Authority.js";
import { ByteTier, createMemoryByteStore } from "./ByteTier.js";
import { createMemoryNamespaceStorage } from "./NamespaceStorage.js";

const OWNER = "1000000005";
const NAMESPACE = "instance.media";

/** Bytes of a length, each its index mod 251, so two lengths differ */
const bytesOf = (length: number, seed = 0) => Uint8Array.from({ length }, (_, index) => (index + seed) % 251);
const text = (length: number, seed = 0) => encodeBase64Url(bytesOf(length, seed));

let clients: SyncClient[] = [];
let authorities: Authority[] = [];

afterEach(() => {
    clients.forEach((client) => client.stop());
    authorities.forEach((authority) => authority.close());
    clients = [];
    authorities = [];
});

const setup = async (options: { maxOwnerBytes?: number } = {}) => {
    const store = createMemoryByteStore();
    const tier = new ByteTier(store, options);
    const authority = await createAuthority({ namespace: NAMESPACE, storage: createMemoryNamespaceStorage(), createParents: true, history: 10, bytes: { tier, owner: OWNER } });
    authorities.push(authority);
    authority.write({ path: "$.data", op: "set", value: {} });
    const { transport } = createInProcessTransport(authority);
    const connect = () => {
        const visible: Store<any> = createStore({});
        const client = createSyncClient({ namespace: NAMESPACE, bridge: createStoreBridge(visible), transport, backoff: () => 0 });
        clients.push(client);
        client.start();
        return { visible, client };
    };
    return { store, tier, authority, connect };
};

describe("byte values", () => {
    it("should tell byte paths from other paths", () => {
        // Arrange
        const paths = ["$.v.init", "$.v.segments.s3.bytes", "$.i.pixels.r0.c12", "$.v.segments.3.bytes", "$.i.pixels.c0.r0", "$.v.name"];

        // Act
        const found = paths.map(isBytePath);

        // Assert
        expect(found).toEqual([true, true, true, false, false, false]);
    });

    it("should take a value over 1 KiB as bytes and keep a block's compression", () => {
        // Arrange
        const block = `deflate:${text(2000)}`;

        // Act
        const found = bytesOfText(block);
        const small = bytesOfText(text(1000));

        // Assert
        expect(found?.prefix).toBe("deflate");
        expect(found?.bytes).toEqual(bytesOf(2000));
        expect(small).toBeUndefined();
    });

    it("should log, keep and send a byte value as its reference while readers see its text", async () => {
        // Arrange
        const { authority, store, connect } = await setup();
        const writer = connect();
        const reader = connect();
        await settle();

        // Act
        writer.visible.set("$.data.clip", { type: "video/mp4", init: text(4000), segments: { s0: { at: 0, bytes: text(5000, 1) } } });
        await settle(60);
        await authority.flush();

        // Assert
        const held = authority.get("$.data.clip") as { init: unknown; segments: { s0: { bytes: unknown } } };
        expect(isByteRef(held.init)).toBe(true);
        expect(isByteRef(held.segments.s0.bytes)).toBe(true);
        expect(authority.changesSince(0)?.some((change) => JSON.stringify(change).includes(text(4000)))).toBe(false);
        expect(await store.list(OWNER)).toHaveLength(2);
        expect(reader.visible.get("$.data.clip.init")).toBe(text(4000));
        // a segment shows as its reference until a window covers it
        expect(isByteRef(reader.visible.get("$.data.clip.segments.s0.bytes"))).toBe(true);
    });

    it("should read a window of segments and follow appends while it is open", async () => {
        // Arrange
        const { authority, connect } = await setup();
        authority.write({ path: "$.data.live", op: "set", value: { type: "video/webm", live: true, segments: { s0: { at: 0, bytes: text(3000, 0) }, s1: { at: 2, bytes: text(3000, 1) } } } });
        const viewer = connect();
        await settle();

        // Act
        await viewer.client.openWindow("$.data.live.segments", "s1", 4);
        await settle();
        authority.write({ path: "$.data.live.segments.s2", op: "set", value: { at: 4, bytes: text(3000, 2) } });
        await settle(60);

        // Assert
        expect(isByteRef(viewer.visible.get("$.data.live.segments.s0.bytes"))).toBe(true);
        expect(viewer.visible.get("$.data.live.segments.s1.bytes")).toBe(text(3000, 1));
        expect(viewer.visible.get("$.data.live.segments.s2.bytes")).toBe(text(3000, 2));
    });

    it("should undo a painted block back to the reference it held", async () => {
        // Arrange
        const { authority, connect } = await setup();
        const painter = connect();
        await settle();
        painter.visible.set("$.data.image", { width: 64, height: 64, block: 64, pixels: { r0: { c0: `deflate:${text(2000)}` } } });
        await settle(40);
        const before = authority.get("$.data.image.pixels.r0.c0");
        painter.visible.set("$.data.image.pixels.r0.c0", `deflate:${text(2000, 7)}`);
        await settle(40);

        // Act
        painter.client.undo();
        await settle(60);

        // Assert
        expect(authority.get("$.data.image.pixels.r0.c0")).toEqual(before);
        expect(painter.visible.get("$.data.image.pixels.r0.c0")).toBe(`deflate:${text(2000)}`);
    });

    it("should refuse a reference to bytes the owner does not hold", async () => {
        // Arrange
        const { authority } = await setup();
        const forged = { [BYTE_REF_KEY]: "a".repeat(64), size: 2000 };

        // Act
        const answer = authority.submit({ id: "c1", path: "$.data.clip", op: "set", value: { init: forged }, base: 0 }, { clientId: "x" });

        // Assert
        expect(answer.result).toBe("rejected");
        expect(authority.get("$.data.clip")).toBeUndefined();
    });

    it("should refuse bytes past the owner's quota", async () => {
        // Arrange
        const { authority } = await setup({ maxOwnerBytes: 3000 });

        // Act
        const first = authority.submit({ id: "c1", path: "$.data.a", op: "set", value: { init: text(2000) }, base: 0 }, { clientId: "x" });
        const second = authority.submit({ id: "c2", path: "$.data.b", op: "set", value: { init: text(2000, 3) }, base: 0 }, { clientId: "x" });

        // Assert
        expect(first.result).toBe("applied");
        expect(second.result).toBe("rejected");
    });

    it("should serve the bytes of a path to the node's own reads", async () => {
        // Arrange
        const { authority } = await setup();
        authority.write({ path: "$.data.doc", op: "set", value: { type: "application/pdf", segments: { s0: { at: 0, bytes: text(1500) }, s1: { at: 1500, bytes: text(1500, 9) } } } });

        // Act
        const all = await authority.readBytes("$.data.doc");
        const window = await authority.readBytes("$.data.doc.segments", { from: "s1", count: 1 });

        // Assert
        expect(all.map((entry) => entry.path)).toEqual(["$.data.doc.segments.s0.bytes", "$.data.doc.segments.s1.bytes"]);
        expect(window).toEqual([{ path: "$.data.doc.segments.s1.bytes", bytes: bytesOf(1500, 9) }]);
    });

    it("should keep bytes another owner's namespace carries in memory for a new owner", async () => {
        // Arrange
        const tier = new ByteTier(createMemoryByteStore());
        const ref = tier.hold("1000000001", bytesOf(3000));

        // Act
        const adopted = tier.adopt("1000000002", ref?.[BYTE_REF_KEY] as string);

        // Assert
        expect(adopted).toBe(true);
        expect(tier.knows("1000000002", ref?.[BYTE_REF_KEY] as string)).toBe(true);
    });

    it("should copy bytes another owner stores when a reference to them is adopted, at the next flush", async () => {
        // Arrange
        const store = createMemoryByteStore();
        const first = new ByteTier(store);
        const ref = first.hold("1000000001", bytesOf(3000));
        await first.flush("1000000001");
        // a tier that has the first owner loaded, and none of its bytes in memory
        const tier = new ByteTier(store);
        await tier.load("1000000001");

        // Act
        const adopted = tier.adopt("1000000002", ref?.[BYTE_REF_KEY] as string);
        await tier.flush("1000000002");

        // Assert
        expect(adopted).toBe(true);
        expect((await store.list("1000000002")).map((stored) => stored.hash)).toEqual([ref?.[BYTE_REF_KEY]]);
    });

    it("should take byte values saved as text as references when a namespace loads", async () => {
        // Arrange
        const storage = createMemoryNamespaceStorage();
        await storage.save(NAMESPACE, { state: { data: { clip: { init: text(2000) } } }, revision: 1, log: [], applied: [] } as never);
        const tier = new ByteTier(createMemoryByteStore());

        // Act
        const authority = await createAuthority({ namespace: NAMESPACE, storage, bytes: { tier, owner: OWNER } });
        authorities.push(authority);

        // Assert
        expect(isByteRef(authority.get("$.data.clip.init"))).toBe(true);
        expect(tier.knows(OWNER, (authority.get("$.data.clip.init") as { [BYTE_REF_KEY]: string })[BYTE_REF_KEY])).toBe(true);
    });
});
