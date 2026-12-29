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

const setup = async (options: { limitOf?: (owner: string) => number } = {}) => {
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
        const { authority } = await setup({ limitOf: () => 3000 });

        // Act
        const first = authority.submit({ id: "c1", path: "$.data.a", op: "set", value: { init: text(2000) }, base: 0 }, { clientId: "x" });
        const second = authority.submit({ id: "c2", path: "$.data.b", op: "set", value: { init: text(2000, 3) }, base: 0 }, { clientId: "x" });

        // Assert
        expect(first.result).toBe("applied");
        expect(second.result).toBe("rejected");
    });

    it("should ask the limit of each owner it holds bytes for", () => {
        // Arrange
        const tier = new ByteTier(createMemoryByteStore(), { limitOf: (owner) => (owner === "big" ? 5000 : 1000) });

        // Act
        const big = tier.hold("big", bytesOf(2000));
        const small = tier.hold("small", bytesOf(2000));

        // Assert
        expect(big).toBeDefined();
        expect(small).toBeUndefined();
        expect(tier.limit("big")).toBe(5000);
    });

    it("should let written bytes leave memory once stored, and keep bytes read", async () => {
        // Arrange
        const tier = new ByteTier(createMemoryByteStore());
        const written = tier.hold("owner", bytesOf(2000));
        const read = tier.hold("owner", bytesOf(3000));
        await tier.flush("owner");
        await tier.read("owner", read?.["@bytes"] as string);
        const later = tier.hold("owner", bytesOf(4000));
        const readBeforeStored = await tier.read("owner", later?.["@bytes"] as string);

        // Act
        await tier.flush("owner");

        // Assert: the bytes read from the store and the bytes read before they were stored stay
        expect(tier.hotSize()).toBe(3000 + 4000);
        expect(readBeforeStored?.byteLength).toBe(4000);
        expect((await tier.read("owner", written?.["@bytes"] as string))?.byteLength).toBe(2000);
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

    it("should refuse a reference to bytes the owner holds that this namespace never referred to", async () => {
        // Arrange
        const { tier, authority } = await setup();
        const other = await createAuthority({ namespace: "instance.other", storage: createMemoryNamespaceStorage(), createParents: true, bytes: { tier, owner: OWNER } });
        authorities.push(other);
        other.write({ path: "$.data.secret", op: "set", value: { init: text(3000) } });
        const ref = other.get("$.data.secret.init") as unknown;

        // Act
        const answer = authority.submit({ id: "c1", path: "$.data.clip", op: "set", value: { init: ref as never }, base: 0 }, { clientId: "x" });

        // Assert
        expect(isByteRef(ref)).toBe(true);
        expect(answer.result).toBe("rejected");
        expect(authority.get("$.data.clip")).toBeUndefined();
    });

    it("should take a reference to bytes this namespace already refers to", async () => {
        // Arrange
        const { authority } = await setup();
        authority.write({ path: "$.data.clip", op: "set", value: { init: text(3000) } });
        const ref = authority.get("$.data.clip.init") as unknown;

        // Act
        const answer = authority.submit({ id: "c1", path: "$.data.copy", op: "set", value: { init: ref as never }, base: authority.revision() }, { clientId: "x" });

        // Assert
        expect(answer.result).toBe("applied");
        expect(authority.get("$.data.copy.init")).toEqual(ref);
    });

    it("should refuse an append that takes a record past 100 MiB", async () => {
        // Arrange
        const { authority } = await setup();
        authority.write({ path: "$.data.live", op: "set", value: { type: "video/webm", live: true, segments: { s0: { at: 0, bytes: text(2 * 1024 * 1024) } } } });
        const ref = authority.get("$.data.live.segments.s0.bytes") as never;
        const answers = [];

        // Act
        for (let index = 1; index <= 50; index++) {
            answers.push(authority.submit({ id: `c${index}`, path: `$.data.live.segments.s${index}`, op: "set", value: { at: index, bytes: ref }, base: authority.revision() }, { clientId: "x" }).result);
        }

        // Assert
        expect(answers.slice(0, 49).every((result) => result === "applied")).toBe(true);
        expect(answers[49]).toBe("rejected");
        expect(authority.get("$.data.live.segments.s50")).toBeUndefined();
    });

    it("should let a client set metadata and repaint blocks inside a record, and refuse other writes inside it", async () => {
        // Arrange
        const { authority } = await setup();
        authority.write({ path: "$.data.video1", op: "set", value: { type: "video/mp4", codec: "avc1", size: 3000, name: "Intro", segments: { s0: { at: 0, bytes: text(3000) } } } });
        authority.write({ path: "$.data.cover", op: "set", value: { width: 256, height: 256, block: 256, pixel: "rgba", pixels: { r0: { c0: "deflate:abc" } } } });
        const submit = (id: string, path: string, value: unknown) => authority.submit({ id, path, op: "set", value: value as never, base: authority.revision() }, { clientId: "x" }).result;

        // Act
        const name = submit("c1", "$.data.video1.name", "Intro v2");
        const block = submit("c2", "$.data.cover.pixels.r0.c0", "deflate:abd");
        const codec = submit("c3", "$.data.video1.codec", "vp9");
        const append = submit("c4", "$.data.video1.segments.s1", { at: 4, bytes: "short" });
        const nested = submit("c5", "$.data.video1.poster", { pixels: { r0: { c0: "deflate:x" } } });
        const whole = submit("c6", "$.data.video1", { type: "video/mp4", codec: "vp9", size: 4, segments: { s0: { at: 0, bytes: "abcd" } } });

        // Assert
        expect([name, block, codec, append, nested, whole]).toEqual(["applied", "applied", "rejected", "rejected", "rejected", "applied"]);
    });

    it("should let a client append to a live record", async () => {
        // Arrange
        const { authority } = await setup();
        authority.write({ path: "$.data.cam", op: "set", value: { type: "video/webm", codec: "", size: 0, live: true, segments: {} } });

        // Act
        const append = authority.submit({ id: "c1", path: "$.data.cam.segments.s0", op: "set", value: { at: 0, bytes: text(2000) }, base: authority.revision() }, { clientId: "x" });
        const size = authority.submit({ id: "c2", path: "$.data.cam.size", op: "set", value: 2000, base: authority.revision() }, { clientId: "x" });

        // Assert
        expect([append.result, size.result]).toEqual(["applied", "applied"]);
    });

    it("should store the bytes of a change server logic refuses at once, not at the next save", async () => {
        // Arrange
        const { authority, store } = await setup();
        authority.onChange("$.data.locked", () => ({ result: "reject", reason: "locked" }));
        const before = (await store.list(OWNER)).length;

        // Act
        const answer = authority.submit({ id: "c1", path: "$.data.locked", op: "set", value: { segments: { s0: { at: 0, bytes: text(3000, 7) } } }, base: authority.revision() }, { clientId: "x" });
        await settle();
        const after = (await store.list(OWNER)).length;

        // Assert
        expect(answer.result).toBe("rejected");
        expect(after).toBe(before + 1);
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
