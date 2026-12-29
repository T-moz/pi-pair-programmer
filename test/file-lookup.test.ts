import { expect, it } from "vitest";
import { looksUpFiles } from "../src/file-lookup.js";

it.each(["read", "grep", "find", "ls", "glob"])(
  "treats %s on a file as a lookup",
  (toolName) => {
    expect(looksUpFiles(toolName, {})).toBe(true);
    for (const target of [
      "src/main.ts",
      "src/main.ts:10-20,40+5",
      "src/main.ts:raw:2-4",
      "src/main.ts:-60\n",
      "/repo/with space/[id].tsx",
      String.raw`C:\repo\main.ts:12`,
      "site/www.example/index.html",
      "",
    ])
      expect(looksUpFiles(toolName, { path: target })).toBe(true);
  },
);

it.each([
  "bash",
  "edit",
  "write",
  "powershell",
  "Read",
  "web_search",
  "ast_grep",
  "constructor",
])("does not treat %s as a lookup", (toolName) => {
  expect(looksUpFiles(toolName, { path: "src/main.ts" })).toBe(false);
});

it.each([
  "xd://grep",
  " XD://grep\n",
  "x\nd://grep",
  "xd:/grep",
  "ssh://host/file",
  "local:/plan.md",
  "/repo/local://plan.md",
  "urn:example:document",
  "https://example.com",
  "https:/example.com",
  "WWW.example.com",
  "@www.example.com",
  "src/main.ts; www.example.com",
  "src/main.ts;xd://grep",
  '["src/main.ts","xd://grep"]',
  String.raw`["xd\u003a//grep"]`,
  "manual.pdf:image",
  7,
  ["xd://grep"],
])("does not treat the address %j as a file", (target) => {
  expect(looksUpFiles("read", { path: target })).toBe(false);
  expect(looksUpFiles("grep", { paths: target })).toBe(false);
});
