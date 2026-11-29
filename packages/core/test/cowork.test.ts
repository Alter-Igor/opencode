import { describe, expect, test } from "bun:test"
import { fileKey, pruneRegistry, repoKey } from "../src/cowork"

const NOW = 1_000_000
const MIN = 60_000

describe("fileKey", () => {
  test("normalises backslashes to forward slashes", () => {
    expect(fileKey("src\\foo\\bar.ts")).toBe("src/foo/bar.ts")
  })

  test("strips leading slash", () => {
    expect(fileKey("/packages/core/src/index.ts")).toBe("packages/core/src/index.ts")
  })

  test("lowercases windows drive and path components", () => {
    expect(fileKey("X:\\OpenCode\\Packages\\Core\\file.ts")).toBe("x:/opencode/packages/core/file.ts")
  })

  test("preserves internal forward slashes", () => {
    expect(fileKey("a/b/c.txt")).toBe("a/b/c.txt")
  })
})

describe("repoKey", () => {
  test("extracts last path segment for windows paths", () => {
    expect(repoKey("X:\\opencode")).toBe("opencode")
    expect(repoKey("C:\\Users\\dev\\project-alpha")).toBe("project-alpha")
  })

  test("extracts last path segment for unix paths", () => {
    expect(repoKey("/home/user/work/my-repo")).toBe("my-repo")
  })

  test("ignores trailing slashes", () => {
    expect(repoKey("X:\\opencode\\")).toBe("opencode")
    expect(repoKey("/repo/dir///")).toBe("dir")
  })

  test("is case-insensitive", () => {
    expect(repoKey("X:\\OpenCode")).toBe("opencode")
  })
})

describe("pruneRegistry", () => {
  test("drops claims past their expiry", () => {
    const pruned = pruneRegistry(
      {
        claims: {
          "live.ts": { sessionID: "s1" as never, claimedAt: NOW - MIN, expiresAt: NOW + MIN },
          "stale.ts": { sessionID: "s2" as never, claimedAt: NOW - 20 * MIN, expiresAt: NOW - MIN },
        },
        touches: {},
      },
      NOW,
    )
    expect(Object.keys(pruned.claims)).toEqual(["live.ts"])
  })

  test("drops touches older than the 5-minute window", () => {
    const pruned = pruneRegistry(
      {
        claims: {},
        touches: {
          s1: { "recent.ts": NOW - 4 * MIN, "old.ts": NOW - 6 * MIN },
          s2: { "ancient.ts": NOW - 30 * MIN },
        },
      },
      NOW,
    )
    expect(Object.keys(pruned.touches.s1)).toEqual(["recent.ts"])
    // a session whose only touch expired loses its entry entirely
    expect(pruned.touches.s2).toBeUndefined()
  })

  test("keeps claims and touches that are still fresh", () => {
    const pruned = pruneRegistry(
      {
        claims: { "a.ts": { sessionID: "s1" as never, claimedAt: NOW, expiresAt: NOW + 9 * MIN } },
        touches: { s1: { "a.ts": NOW } },
      },
      NOW,
    )
    expect(Object.keys(pruned.claims)).toEqual(["a.ts"])
    expect(Object.keys(pruned.touches.s1)).toEqual(["a.ts"])
  })
})
