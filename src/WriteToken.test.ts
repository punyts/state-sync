import { describe, expect, it } from "vitest";
import type { PathPattern } from "@punyts/state";
import { patternHolds, patternsOverlap, patternTouches, readTokenPattern, scopeOf, scopesOverlap, tokenPatternPath } from "./WriteToken.js";

const pattern = (source: string): PathPattern => readTokenPattern(source) as PathPattern;

describe("a write token's patterns", () => {
    it("should read keys and stars, drop a last double star, and refuse what is not a pattern", () => {
        // Arrange
        const sources = ["$", "$.**", "$.screens.*.children", "$.data.records.**", "$.data.**.x", "$.a.{id}", "data", "$.a..b"];

        // Act
        const read = sources.map((source) => {
            const found = readTokenPattern(source);
            return found === undefined ? undefined : tokenPatternPath(found);
        });

        // Assert
        expect(read).toEqual(["$", "$", "$.screens.*.children", "$.data.records", undefined, undefined, undefined, undefined]);
    });

    it("should hold the paths at or below a match, and be touched by a change of one of their ancestors", () => {
        // Arrange
        const children = pattern("$.screens.*.children");

        // Act
        const holds = ["$.screens.home.children", "$.screens.home.children.c1", "$.screens.home", "$.screens.home.title"].map((path) => patternHolds(children, path));
        const touches = ["$", "$.screens", "$.screens.home", "$.screens.home.children.c1", "$.screens.home.title", "$.data"].map((path) => patternTouches(children, path));

        // Assert
        expect(holds).toEqual([true, true, false, false]);
        expect(touches).toEqual([true, true, true, true, false, false]);
    });

    it("should overlap where a path matches both, or one's match is an ancestor of the other's", () => {
        // Arrange
        const pairs: Array<[string, string]> = [
            ["$.data.a", "$.data.a"],
            ["$.data.a", "$.data.b"],
            ["$.data.*", "$.data.b"],
            ["$.data", "$.data.b.c"],
            ["$.data.*.x", "$.data.b.y"],
            ["$.data.*.x", "$.data.b.x.z"],
            ["$.data.**", "$.data.b.y"],
            ["$", "$.anything"],
            ["$.screens.*.children", "$.data.**"]
        ];

        // Act
        const overlaps = pairs.map(([a, b]) => [patternsOverlap(pattern(a), pattern(b)), patternsOverlap(pattern(b), pattern(a))]);

        // Assert
        expect(overlaps).toEqual([[true, true], [false, false], [true, true], [true, true], [false, false], [true, true], [true, true], [true, true], [false, false]]);
    });

    it("should read a scope of one owner, and overlap scopes by address, pattern and prefix", () => {
        // Arrange
        const drafts = [{ address: "alice/apps/notes", pattern: "$.data.drafts" }];
        const notes = [{ address: "alice/apps/notes", pattern: "$.data.notes.*" }];
        const other = [{ address: "alice/apps/todo", pattern: "$" }];
        const prefix = [{ prefix: "alice/apps/", pattern: "$", addresses: ["alice/apps/todo"] }];

        // Act
        const read = scopeOf([...drafts, ...notes, { address: "alice/apps/todo", pattern: "$.a" }, { address: "alice/apps/todo", pattern: "$" }]);
        const refused = [scopeOf([]), scopeOf([...drafts, { address: "bob/apps/x", pattern: "$" }]), scopeOf([{ prefix: "alice/apps/", pattern: "$.data", addresses: ["alice/apps/a"] }]), scopeOf([{ prefix: "alice/apps/", pattern: "$", addresses: ["alice/other/a"] }])];
        const overlaps = [scopesOverlap(drafts, notes), scopesOverlap(drafts, other), scopesOverlap(prefix, drafts), scopesOverlap(prefix, other), scopesOverlap(prefix, [{ prefix: "alice/", pattern: "$", addresses: ["alice/x"] }])];

        // Assert
        expect(read?.owner).toBe("alice");
        expect([...(read?.namespaces ?? new Map())].map(([address, patterns]) => [address, patterns.map(tokenPatternPath)])).toEqual([["alice/apps/notes", ["$.data.drafts", "$.data.notes.*"]], ["alice/apps/todo", ["$"]]]);
        expect(refused).toEqual([undefined, undefined, undefined, undefined]);
        expect(overlaps).toEqual([false, false, true, true, true]);
    });
});
