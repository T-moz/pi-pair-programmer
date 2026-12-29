import { execFile } from "node:child_process";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, expect, it } from "vitest";
import {
  CONFIG_FILE,
  DEFAULT_REVIEWERS,
  loadReviewers,
  matchingReviewers,
  reviewerKey,
  type ReviewerConfig,
} from "../src/reviewers.js";

const directories: string[] = [];

async function temporaryDirectory(): Promise<string> {
  const directory = await mkdtemp(
    path.join(tmpdir(), "pair-programmer-reviewers-"),
  );
  directories.push(directory);
  return directory;
}

afterEach(async () => {
  await Promise.all(
    directories
      .splice(0)
      .map((directory) => rm(directory, { recursive: true, force: true })),
  );
});

async function configured(
  directory: string,
): Promise<readonly ReviewerConfig[]> {
  const setup = await loadReviewers(directory);
  expect(setup.kind).toBe("configured");
  return setup.reviewers;
}

it("uses one current-model reviewer when the optional config does not exist", async () => {
  const directory = await temporaryDirectory();
  const setup = await loadReviewers(directory);
  expect(setup).toEqual({
    kind: "default",
    root: directory,
    searchedUpTo: directory,
    reviewers: DEFAULT_REVIEWERS,
  });
  expect(setup.reviewers).toHaveLength(1);
  expect(setup.reviewers[0]?.model).toBe("current");
});

it("finds the config in a parent folder up to the git root and roots globs there", async () => {
  const repository = await temporaryDirectory();
  const app = path.join(repository, "app", "src");
  await mkdir(path.join(repository, ".git"));
  await mkdir(app, { recursive: true });
  const reviewer: ReviewerConfig = {
    model: "current",
    prompt: "Review the app",
    include: ["app/src/**/*.ts"],
    exclude: [],
  };
  await writeFile(
    path.join(repository, CONFIG_FILE),
    JSON.stringify({ reviewers: [reviewer] }),
  );
  expect(await loadReviewers(app)).toEqual({
    kind: "configured",
    root: repository,
    reviewers: [reviewer],
  });

  const nearest: ReviewerConfig = { ...reviewer, include: ["src/**/*.ts"] };
  await writeFile(
    path.join(repository, "app", CONFIG_FILE),
    JSON.stringify({ reviewers: [nearest] }),
  );
  expect(await loadReviewers(app)).toEqual({
    kind: "configured",
    root: path.join(repository, "app"),
    reviewers: [nearest],
  });
});

it("stops at the git root and ignores configs above it", async () => {
  const parent = await temporaryDirectory();
  const repository = path.join(parent, "repository");
  const app = path.join(repository, "app");
  await mkdir(app, { recursive: true });
  await writeFile(path.join(repository, ".git"), "gitdir: elsewhere\n");
  await writeFile(
    path.join(parent, CONFIG_FILE),
    JSON.stringify({ reviewers: [] }),
  );
  expect(await loadReviewers(app)).toEqual({
    kind: "default",
    root: app,
    searchedUpTo: repository,
    reviewers: DEFAULT_REVIEWERS,
  });
});

it("only shares reviewers with exact Git roots, including worktrees, after searching for local rules", async () => {
  const parent = await realpath(await temporaryDirectory());
  const repository = path.join(parent, "app");
  const src = path.join(repository, "src");
  const nested = path.join(src, "nested");
  await mkdir(nested, { recursive: true });
  await writeFile(path.join(nested, ".git"), "");
  await promisify(execFile)("git", [
    "init",
    "--quiet",
    "--separate-git-dir",
    path.join(parent, "metadata"),
    repository,
  ]);
  const shared = {
    roots: new Set([parent, repository]),
    reviewers: [
      {
        model: "current",
        prompt: "Check the app",
        include: ["src/**/*.ts"],
        exclude: [],
      },
    ],
  };
  expect((await loadReviewers(parent, shared)).kind).toBe("default");
  expect((await loadReviewers(nested, shared)).kind).toBe("default");
  shared.roots.add(nested);
  expect((await loadReviewers(nested, shared)).kind).toBe("default");
  expect(await loadReviewers(src, shared)).toEqual({
    kind: "shared",
    root: repository,
    reviewers: shared.reviewers,
  });
  const local = path.join(src, CONFIG_FILE);
  await writeFile(local, JSON.stringify({ reviewers: [] }));
  expect(await loadReviewers(src, shared)).toEqual({
    kind: "configured",
    root: src,
    reviewers: [],
  });
  await writeFile(local, "{");
  await expect(loadReviewers(src, shared)).rejects.toThrow(local);
});

it("only reads the working directory outside a git repository", async () => {
  const parent = await temporaryDirectory();
  const child = path.join(parent, "child");
  await mkdir(child);
  await writeFile(
    path.join(parent, CONFIG_FILE),
    JSON.stringify({ reviewers: [] }),
  );
  expect(await loadReviewers(child)).toMatchObject({
    kind: "default",
    root: child,
    searchedUpTo: child,
  });
});

it("reports a non-missing unreadable config instead of falling back", async () => {
  const directory = await temporaryDirectory();
  const file = path.join(directory, "pair-programmer.reviewers.json");
  await mkdir(file);
  await expect(loadReviewers(directory)).rejects.toThrow(file);
});

it("loads exactly the configured reviewers and honors an explicitly empty list", async () => {
  const directory = await temporaryDirectory();
  const file = path.join(directory, "pair-programmer.reviewers.json");
  await writeFile(file, JSON.stringify({ reviewers: [] }));
  expect(await configured(directory)).toEqual([]);

  const reviewer: ReviewerConfig = {
    model: "provider/model",
    prompt: "Find material errors with file and line evidence",
    include: ["src/**/*.ts"],
    exclude: ["**/*.test.ts"],
  };
  await writeFile(file, JSON.stringify({ reviewers: [reviewer] }));
  expect(await configured(directory)).toEqual([reviewer]);
  const firstLoad = await configured(directory);
  const secondLoad = await configured(directory);
  expect(firstLoad.map(reviewerKey)).toEqual(secondLoad.map(reviewerKey));
});

it("rejects invalid JSON with the configuration path", async () => {
  const directory = await temporaryDirectory();
  const file = path.join(directory, "pair-programmer.reviewers.json");
  await writeFile(file, "not JSON");
  await expect(loadReviewers(directory)).rejects.toThrow(file);
});

it.each([
  ["null", "configuration"],
  ["[]", "configuration"],
  ["{}", "reviewers"],
  ['{"reviewers":{}}', "reviewers"],
  ['{"reviewers":[],"retry":1}', "retry"],
  ['{"reviewers":[],"additionalRoots":{"../app":[]}}', "additionalRoots"],
  ['{"reviewers":[],"additionalRoots":["/app"]}', "additionalRoots[0]"],
  ['{"reviewers":[],"additionalRoots":["../app/"]}', "additionalRoots[0]"],
  ['{"reviewers":[],"additionalRoots":["../*"]}', "additionalRoots[0]"],
  [
    '{"reviewers":[],"additionalRoots":["../app/../other"]}',
    "additionalRoots[0]",
  ],
  ['{"reviewers":[],"additionalRoots":["../app",42]}', "additionalRoots[1]"],
  ['{"reviewers":[null]}', "reviewers[0]"],
  [
    '{"reviewers":[{"model":"current","prompt":"review","include":["*.ts"],"exclude":[],"timeout":1}]}',
    "reviewers[0].timeout",
  ],
  [
    '{"reviewers":[{"model":"","prompt":"review","include":["*.ts"],"exclude":[]}]}',
    "reviewers[0].model",
  ],
  [
    '{"reviewers":[{"model":"current","prompt":"review","include":["*.ts"],"exclude":[],"tools":["bash"]}]}',
    "reviewers[0].tools[0]",
  ],
  [
    '{"reviewers":[{"model":"current","prompt":"review","include":["*.ts"],"exclude":[],"tools":["read","edit"]}]}',
    "reviewers[0].tools[1]",
  ],
  [
    '{"reviewers":[{"model":"current","prompt":"review","include":["*.ts"],"exclude":[],"tools":["read","write"]}]}',
    "reviewers[0].tools[1]",
  ],
  [
    '{"reviewers":[{"model":"current","prompt":"review","include":["*.ts"],"exclude":[],"tools":["grep","web_search"]}]}',
    "reviewers[0].tools must not combine web_search with file tools",
  ],
  [
    '{"reviewers":[{"model":"current","prompt":"review","include":["*.ts"],"exclude":[],"tools":"web_search"}]}',
    "reviewers[0].tools",
  ],
  [
    '{"reviewers":[{"model":"current","prompt":"review","include":["*.ts"],"exclude":[],"tools":["web_search","web_search"]}]}',
    "reviewers[0].tools",
  ],
  [
    '{"reviewers":[{"model":"  ","prompt":"review","include":["*.ts"],"exclude":[]}]}',
    "reviewers[0].model",
  ],
  [
    '{"reviewers":[{"model":"current","prompt":"  ","include":["*.ts"],"exclude":[]}]}',
    "reviewers[0].prompt",
  ],
  [
    '{"reviewers":[{"model":"current","prompt":3,"include":["*.ts"],"exclude":[]}]}',
    "reviewers[0].prompt",
  ],
  [
    '{"reviewers":[{"model":"current","prompt":"review","include":null,"exclude":[]}]}',
    "reviewers[0].include",
  ],
  [
    '{"reviewers":[{"model":"current","prompt":"review","include":[],"exclude":[]}]}',
    "reviewers[0].include",
  ],
  [
    '{"reviewers":[{"model":"current","prompt":"review","include":["*.ts"],"exclude":null}]}',
    "reviewers[0].exclude",
  ],
  [
    '{"reviewers":[{"model":"current","prompt":"review","include":[null],"exclude":[]}]}',
    "reviewers[0].include[0]",
  ],
  [
    '{"reviewers":[{"model":"current","prompt":"review","include":[""],"exclude":[]}]}',
    "reviewers[0].include[0]",
  ],
  [
    '{"reviewers":[{"model":"current","prompt":"review","include":["   "],"exclude":[]}]}',
    "reviewers[0].include[0]",
  ],
  [
    '{"reviewers":[{"model":"current","prompt":"review","include":[" *.ts"],"exclude":[]}]}',
    "reviewers[0].include[0]",
  ],
  [
    '{"reviewers":[{"model":"current","prompt":"review","include":["/src/*.ts"],"exclude":[]}]}',
    "reviewers[0].include[0]",
  ],
  [
    '{"reviewers":[{"model":"current","prompt":"review","include":["../*.ts"],"exclude":[]}]}',
    "reviewers[0].include[0]",
  ],
  [
    String.raw`{"reviewers":[{"model":"current","prompt":"review","include":["*.ts"],"exclude":["src\\*.ts"]}]}`,
    "reviewers[0].exclude[0]",
  ],
  [
    '{"reviewers":[{"model":"current","prompt":"review","include":["C:secret.ts"],"exclude":[]}]}',
    "reviewers[0].include[0]",
  ],
  [
    '{"reviewers":[{"model":"current","prompt":"review","include":["src/[bad"],"exclude":[]}]}',
    "reviewers[0].include[0]",
  ],
  [
    '{"reviewers":[{"model":"current","prompt":"review","include":["src/bad]"],"exclude":[]}]}',
    "reviewers[0].include[0]",
  ],
  [
    '{"reviewers":[{"model":"current","prompt":"review","include":["src//*.ts"],"exclude":[]}]}',
    "reviewers[0].include[0]",
  ],
  [
    '{"reviewers":[{"model":"current","prompt":"review","include":["src/./*.ts"],"exclude":[]}]}',
    "reviewers[0].include[0]",
  ],
  [
    '{"reviewers":[{"model":"current","prompt":"review","include":["*.ts"],"exclude":["../private/**"]}]}',
    "reviewers[0].exclude[0]",
  ],
  [
    '{"reviewers":[{"model":"current","prompt":"review","include":["*.ts"],"exclude":["src/{bad"]}]}',
    "reviewers[0].exclude[0]",
  ],
  [
    '{"reviewers":[{"model":"current","prompt":"review","include":["src/@(foo|bar}.ts"],"exclude":[]}]}',
    "reviewers[0].include[0]",
  ],
  [
    '{"reviewers":[{"model":"current","prompt":"review","include":["src/@(foo|bar.ts"],"exclude":[]}]}',
    "reviewers[0].include[0]",
  ],
])(
  "rejects malformed config at the relevant field: %s",
  async (contents, field) => {
    const directory = await temporaryDirectory();
    const file = path.join(directory, "pair-programmer.reviewers.json");
    await writeFile(file, contents);
    const loading = loadReviewers(directory);
    await expect(loading).rejects.toThrow(file);
    await expect(loading).rejects.toThrow(field);
  },
);

it("matches normalized root and nested files, applying exclusions after inclusions", () => {
  const source: ReviewerConfig = {
    model: "current",
    prompt: "source",
    include: ["**/*.ts"],
    exclude: ["**/*.test.ts", "generated/**"],
  };
  const docs: ReviewerConfig = {
    model: "current",
    prompt: "docs",
    include: ["docs/**/*.md"],
    exclude: [],
  };
  const reviewers = [source, docs];
  expect(matchingReviewers("index.ts", reviewers)).toEqual([source]);
  expect(matchingReviewers("src/nested/file.ts", reviewers)).toEqual([source]);
  expect(matchingReviewers(String.raw`src\nested\file.ts`, reviewers)).toEqual([
    source,
  ]);
  expect(matchingReviewers("src/./nested/../file.ts", reviewers)).toEqual([
    source,
  ]);
  expect(matchingReviewers("docs/guide.md", reviewers)).toEqual([docs]);
  expect(matchingReviewers("src/file.test.ts", reviewers)).toEqual([]);
  expect(matchingReviewers("generated/file.ts", reviewers)).toEqual([]);
  expect(matchingReviewers("images/logo.png", reviewers)).toEqual([]);
});

it("matches valid brace globs and hidden files without letting exclusions escape", async () => {
  const directory = await temporaryDirectory();
  const reviewer: ReviewerConfig = {
    model: "current",
    prompt: "Check changes",
    include: ["src/**/*.{ts,tsx}", "src/@(README|CONTRIBUTING).md"],
    exclude: ["src/**/generated/**"],
  };
  await writeFile(
    path.join(directory, "pair-programmer.reviewers.json"),
    JSON.stringify({ reviewers: [reviewer] }),
  );
  const reviewers = await configured(directory);
  expect(matchingReviewers("src/.hidden/file.tsx", reviewers)).toEqual([
    reviewer,
  ]);
  expect(matchingReviewers("src/README.md", reviewers)).toEqual([reviewer]);
  expect(matchingReviewers("src/OTHER.md", reviewers)).toEqual([]);
  expect(matchingReviewers("src/generated/file.ts", reviewers)).toEqual([]);
  expect(matchingReviewers("src/.hidden/generated/file.ts", reviewers)).toEqual(
    [],
  );
  expect(matchingReviewers("../src/file.ts", reviewers)).toEqual([]);
});

it.each([
  "",
  ".",
  "..",
  "../outside.ts",
  String.raw`..\outside.ts`,
  "src/../../outside.ts",
  "/outside/file.ts",
  "C:outside.ts",
  String.raw`C:\private\file.ts`,
  String.raw`\\server\share\file.ts`,
  `src/${String.fromCodePoint(0)}file.ts`,
])(
  "never matches a path outside the project or an invalid file: %s",
  (file) => {
    expect(matchingReviewers(file, DEFAULT_REVIEWERS)).toEqual([]);
  },
);

it("uses semantic reviewer identity regardless of pattern order", () => {
  const first: ReviewerConfig = {
    model: "current",
    prompt: "Check correctness",
    include: ["src/**/*.ts", "test/**/*.ts"],
    exclude: ["src/generated/**", "**/*.snap.ts"],
  };
  const same: ReviewerConfig = {
    ...first,
    include: first.include.toReversed(),
    exclude: first.exclude.toReversed(),
  };
  const changed: ReviewerConfig = { ...first, prompt: "Check security" };
  const key = reviewerKey(first);
  expect(key).toBe(reviewerKey(same));
  expect(key).not.toBe(reviewerKey(changed));
  expect(key).not.toBe(reviewerKey({ ...first, model: "other/model" }));
  expect(key).not.toBe(reviewerKey({ ...first, include: ["src/**/*.ts"] }));
  expect(key).not.toBe(reviewerKey({ ...first, exclude: [] }));
});

it.each([[["web_search"]], [["read", "grep", "find", "ls"]]] as const)(
  "loads configured reviewer tools %j and keys reviewers by them",
  async (tools) => {
    const directory = await temporaryDirectory();
    const base: ReviewerConfig = {
      model: "current",
      prompt: "Check current library APIs",
      include: ["**/*.ts"],
      exclude: [],
    };
    const withTools: ReviewerConfig = { ...base, tools };
    await writeFile(
      path.join(directory, "pair-programmer.reviewers.json"),
      JSON.stringify({ reviewers: [withTools] }),
    );
    expect((await loadReviewers(directory)).reviewers).toEqual([withTools]);
    expect(reviewerKey(withTools)).not.toBe(reviewerKey(base));
    expect(reviewerKey({ ...base, tools: [] })).toBe(reviewerKey(base));
  },
);
