import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { expect, it, vi } from "vitest";
import guardReviewer from "../src/omp-reviewer-guard.js";

function verdict(input: Record<string, unknown>): unknown {
  const on =
    vi.fn<(name: string, handler: (event: unknown) => unknown) => void>();
  guardReviewer({ on } as unknown as ExtensionAPI);
  expect(on).toHaveBeenCalledExactlyOnceWith("tool_call", expect.any(Function));
  return on.mock.calls[0]?.[1]({ toolName: "read", input });
}

it.each([
  "https://example.com/?q=secret",
  "HTTPS:/example.com",
  "www.example.com/x",
  "src;www.example.com",
  "src/*;ssh://host/etc/passwd",
  "/repo/local://x",
  "mr://host/group/project/1/diff",
  "xd://web_search",
])("blocks %s in a file tool", (target) => {
  expect(verdict({ path: target })).toEqual({
    block: true,
    reason: "Reviewers can only open local files.",
  });
  expect(verdict({ file_path: target })).toBeDefined();
});

it.each([
  "src/a.ts",
  "src/a.ts:50-100:raw",
  "src/www.ts",
  "src/**/*.{ts,tsx};!**/*.test.ts",
  "C:/repo/src/a.ts",
  String.raw`C:\repo\src\a.ts`,
])("allows the local path %s", (target) => {
  expect(verdict({ path: target })).toBeUndefined();
});

it("allows a search for URL text", () => {
  expect(
    verdict({ pattern: "https://example.com", path: "src" }),
  ).toBeUndefined();
});
