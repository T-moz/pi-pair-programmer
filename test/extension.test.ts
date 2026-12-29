import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import * as fsPromises from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import type {
  ExtensionAPI,
  ExtensionCommandContext,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
  type Mock,
} from "vitest";
import { z } from "zod";
import * as changeEvidence from "../src/change-evidence.js";
import pairProgrammer from "../src/index.js";
import { PairStats, type StatsSnapshot } from "../src/pair-stats.js";
import {
  isInherited,
  reviewFile,
  ReviewTimeoutError,
  type ProposedFinding,
} from "../src/review-runner.js";
import type { Finding } from "../src/review-store.js";
import * as reviewerModule from "../src/reviewers.js";

const lifecycleLog = vi.hoisted(() => vi.fn());
vi.mock("../src/logger.js", () => ({
  createPairLogger: () =>
    Promise.resolve({
      log: lifecycleLog,
      close: () => Promise.resolve(),
    }),
}));

const realpathPauses = vi.hoisted(() => new Map<string, Promise<null>[]>());
const matchingCalls = vi.hoisted(() => new Map<string, number>());
const statCalls = vi.hoisted(() => new Map<string, number>());
const realpathCompletions = vi.hoisted(() => new Map<string, number>());
const realpathCalls = vi.hoisted(() => new Map<string, number>());
const realpathFinished = vi.hoisted(() => new Map<string, number>());
const sourceReadPauses = vi.hoisted(() => new Map<string, Promise<null>[]>());
const sourceReadCalls = vi.hoisted(() => new Map<string, number>());
const sourceReadFinished = vi.hoisted(() => new Map<string, number>());

vi.mock("node:fs/promises", async (importOriginal) => {
  const original = await importOriginal<typeof fsPromises>();
  return {
    ...original,
    realpath: async (requested: string) => {
      realpathCalls.set(requested, (realpathCalls.get(requested) ?? 0) + 1);
      const pause = realpathPauses.get(requested)?.shift();
      try {
        if (pause !== undefined) await pause;
        return await original.realpath(requested);
      } finally {
        realpathFinished.set(
          requested,
          (realpathFinished.get(requested) ?? 0) + 1,
        );
        if (pause !== undefined)
          realpathCompletions.set(
            requested,
            (realpathCompletions.get(requested) ?? 0) + 1,
          );
      }
    },
    stat: async (requested: string) => {
      const result = await original.stat(requested);
      statCalls.set(requested, (statCalls.get(requested) ?? 0) + 1);
      return result;
    },
    readFile: async (requested: string, encoding: "utf8") => {
      sourceReadCalls.set(requested, (sourceReadCalls.get(requested) ?? 0) + 1);
      const pause = sourceReadPauses.get(requested)?.shift();
      try {
        if (pause !== undefined) await pause;
        return await original.readFile(requested, encoding);
      } finally {
        sourceReadFinished.set(
          requested,
          (sourceReadFinished.get(requested) ?? 0) + 1,
        );
      }
    },
  };
});

vi.mock("../src/reviewers.js", async (importOriginal) => {
  const original = await importOriginal<typeof reviewerModule>();
  return {
    ...original,
    matchingReviewers: (
      file: string,
      reviewers: readonly reviewerModule.ReviewerConfig[],
    ) => {
      matchingCalls.set(file, (matchingCalls.get(file) ?? 0) + 1);
      return original.matchingReviewers(file, reviewers);
    },
  };
});

vi.mock("../src/review-runner.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  reviewFile: vi.fn(),
  isInherited: vi.fn(),
}));

const systemOne = vi.hoisted(() => vi.fn<() => Promise<unknown>>());
vi.mock("@typesafe-ai/sdk", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  TypeSafeClient: class {
    readonly systemOne = systemOne;
  },
}));

type Handler = (event: unknown, ctx: ExtensionContext) => unknown;
interface DecisionTool {
  execute: (
    id: string,
    params: {
      findingId: string;
      decision: "accept" | "reject";
      reason: string;
    },
  ) => Promise<{
    content: { type: "text"; text: string }[];
    details: { saved: boolean };
  }>;
}

interface JournalEntry {
  type: "custom";
  customType: "pair-programmer";
  data: {
    action: string;
    finding?: Finding;
    id?: string;
    ids?: string[];
    enabled?: boolean;
  };
}

function findings(entries: JournalEntry[]): Finding[] {
  return entries.flatMap((entry) =>
    entry.data.action === "add" && entry.data.finding
      ? [entry.data.finding]
      : [],
  );
}

async function advanceReviews(assertion: () => void): Promise<void> {
  await vi.waitFor(async () => {
    await vi.advanceTimersByTimeAsync(150);
    assertion();
  });
}

async function pauseSourceRead(
  file: string,
  previousResolutions: number,
): Promise<{ resolve: (value: null) => void; canonical: string }> {
  const canonical = path.join(
    await fsPromises.realpath(path.dirname(file)),
    path.basename(file),
  );
  const previousReads = sourceReadCalls.get(canonical) ?? 0;
  await vi.waitFor(() => {
    expect(realpathFinished.get(file)).toBe(previousResolutions + 1);
  });
  const paused = Promise.withResolvers<null>();
  sourceReadPauses.set(canonical, [paused.promise]);
  await advanceReviews(() => {
    expect(sourceReadCalls.get(canonical)).toBe(previousReads + 1);
  });
  return { resolve: paused.resolve, canonical };
}

async function pausePreparation(
  file: string,
  previousResolutions: number,
): Promise<{ resolve: (value: null) => void; canonical: string }> {
  const canonical = path.join(
    await fsPromises.realpath(path.dirname(file)),
    path.basename(file),
  );
  const previousCanonicalCalls = realpathCalls.get(canonical) ?? 0;
  await vi.waitFor(() => {
    expect(realpathFinished.get(file)).toBe(previousResolutions + 1);
  });
  const paused = Promise.withResolvers<null>();
  realpathPauses.set(canonical, [paused.promise]);
  await advanceReviews(() => {
    expect(realpathCalls.get(canonical)).toBe(previousCanonicalCalls + 1);
  });
  return { resolve: paused.resolve, canonical };
}

const directories: string[] = [];
let testSession = "";
let activeTools: string[] = [];
let allowedTools: string[] | undefined;
let overriddenTools: string[] = [];

async function setup(
  host: "pi" | "omp" = "pi",
  aliasedCwd = false,
  useDefaults = false,
  beforeStart?: (
    cwd: string,
    ctx: ExtensionContext,
    emit: (name: string, event?: unknown) => Promise<unknown>,
  ) => Promise<void>,
): Promise<{
  cwd: string;
  ctx: ExtensionContext;
  emit: (name: string, event?: unknown) => Promise<unknown>;
  command: (name: string, args?: string) => Promise<void>;
  decide: DecisionTool["execute"];
  sendMessage: Mock<ExtensionAPI["sendMessage"]>;
  isIdle: Mock<() => boolean>;
  notify: ReturnType<typeof vi.fn>;
  setStatus: Mock<ExtensionContext["ui"]["setStatus"]>;
  entries: JournalEntry[];
  statsEntries: unknown[];
  activateStatsJournal: (sessionId: string) => unknown[];
  custom: Mock<ExtensionContext["ui"]["custom"]>;
  failEntry: (error?: Error) => void;
  entryAttempts: () => number;
}> {
  const directory = await fsPromises.mkdtemp(
    path.join(tmpdir(), "pair-programmer-extension-"),
  );
  directories.push(directory);
  const cwd = aliasedCwd ? path.join(directory, "aliased-cwd") : directory;
  if (aliasedCwd) await fsPromises.symlink(directory, cwd, "dir");
  if (!useDefaults) {
    await fsPromises.writeFile(
      path.join(cwd, "pair-programmer.reviewers.json"),
      JSON.stringify({
        reviewers: [
          {
            model: "current",
            prompt: "Review behavior",
            include: ["**/*"],
            exclude: [],
          },
          {
            model: "current",
            prompt: "Review risks",
            include: ["**/*"],
            exclude: [],
          },
        ],
      }),
    );
  }
  const hooks = new Map<string, Handler>();
  const commands = new Map<
    string,
    Parameters<ExtensionAPI["registerCommand"]>[1]
  >();
  const entries: JournalEntry[] = [];
  const statsEntries: unknown[] = [];
  let activeStatsEntries = statsEntries;
  const statsJournals = new Map<string, unknown[]>([
    [testSession, statsEntries],
  ]);
  const custom = vi.fn<ExtensionContext["ui"]["custom"]>();
  const transcript: unknown[] = [];
  let entryError: Error | undefined;
  let entryAttempts = 0;
  const notify = vi.fn();
  const setStatus = vi.fn<ExtensionContext["ui"]["setStatus"]>();
  const sendMessage = vi.fn<ExtensionAPI["sendMessage"]>();
  const isIdle = vi.fn<() => boolean>(() => false);
  let decide: DecisionTool["execute"] | undefined;
  pairProgrammer({
    on(name: string, handler: Handler) {
      hooks.set(name, handler);
    },
    registerTool(tool: DecisionTool) {
      decide = tool.execute;
    },
    registerCommand(
      name: string,
      command: Parameters<ExtensionAPI["registerCommand"]>[1],
    ) {
      commands.set(name, command);
    },
    sendMessage,
    getActiveTools: () => [...activeTools],
    getAllTools: () =>
      ["read", "bash", "edit", "write", "grep", "find"].map((name) => ({
        name,
        sourceInfo: {
          source: overriddenTools.includes(name) ? "extension" : "builtin",
        },
      })),
    setActiveTools(names: string[]) {
      activeTools = names.filter(
        (name) => allowedTools === undefined || allowedTools.includes(name),
      );
    },
    appendEntry(customType: string, data: unknown) {
      if (customType === "pair-programmer-stats") {
        if (entryError !== undefined) throw entryError;
        const entry = { type: "custom", customType, data };
        activeStatsEntries.push(entry);
        transcript.push(entry);
        return;
      }
      entryAttempts += 1;
      if (entryError !== undefined) throw entryError;
      if (customType !== "pair-programmer")
        throw new Error(`Unexpected entry ${customType}`);
      const entry: JournalEntry = {
        type: "custom",
        customType,
        data: data as JournalEntry["data"],
      };
      entries.push(entry);
      transcript.push(entry);
    },
  } as unknown as ExtensionAPI);
  if (decide === undefined) throw new Error("Decision tool not registered");
  const ctx = {
    cwd,
    model: { provider: "openai", id: "gpt-5" },
    modelRegistry: host === "pi" ? { streamSimple: vi.fn() } : {},
    isIdle,
    sessionManager: {
      getLeafId: () => null,
      getBranch: () => entries,
      getHeader: vi.fn(() => ({ id: testSession })),
      getEntries: vi.fn(() => transcript),
    },
    hasUI: true,
    mode: host === "pi" ? "tui" : undefined,
    ui: { notify, custom, setStatus },
  } as unknown as ExtensionContext;
  const emit = async (name: string, event: unknown = {}): Promise<unknown> => {
    const handler = hooks.get(name);
    if (!handler) throw new Error(`Missing ${name} hook`);
    return await handler(event, ctx);
  };
  await beforeStart?.(cwd, ctx, emit);
  await emit("session_start", host === "pi" ? { reason: "startup" } : {});
  return {
    cwd,
    ctx,
    emit,
    command: async (name: string, args = "") => {
      const registered = commands.get(name);
      if (!registered) throw new Error(`Missing ${name} command`);
      await registered.handler(args, ctx as ExtensionCommandContext);
    },
    decide,
    sendMessage,
    isIdle,
    notify,
    setStatus,
    entries,
    statsEntries,
    activateStatsJournal: (sessionId: string) => {
      let journal = statsJournals.get(sessionId);
      if (journal === undefined) {
        journal = [];
        statsJournals.set(sessionId, journal);
      }
      activeStatsEntries = journal;
      Object.assign(ctx.sessionManager, {
        getHeader: () => ({ id: sessionId }),
        getEntries: () => activeStatsEntries,
      });
      return journal;
    },
    custom,
    failEntry: (error?: Error) => {
      entryError = error;
    },
    entryAttempts: () => entryAttempts,
  };
}

function rpcSetup(): ReturnType<typeof setup> {
  return setup("pi", false, false, (_cwd, ctx) => {
    Object.assign(ctx, { mode: "rpc" });
    return Promise.resolve();
  });
}

function resettableSession(ctx: ExtensionContext): (type: string) => void {
  const journal = ctx.sessionManager.getEntries() as { type: string }[];
  Object.assign(ctx.sessionManager, {
    getBranch: () => journal,
    getLeafId: () => (journal.length === 0 ? null : String(journal.length - 1)),
    getEntry: (id: string) => {
      const entry = journal[Number(id)];
      return entry === undefined
        ? undefined
        : {
            ...entry,
            id,
            parentId: Number(id) === 0 ? null : String(Number(id) - 1),
          };
    },
  });
  return (type) => {
    journal.push({ type });
  };
}

function persistedStats(
  entries: readonly unknown[],
  sessionId = testSession,
): StatsSnapshot {
  const stats = new PairStats(
    createHash("sha256").update(sessionId).digest("hex"),
    vi.fn(),
  );
  stats.restore(entries);
  return stats.snapshot();
}

type StatsFactory = Parameters<ExtensionContext["ui"]["custom"]>[0];
async function openStatistics(environment: {
  custom: Mock<ExtensionContext["ui"]["custom"]>;
  command: (name: string) => Promise<void>;
}): Promise<string[]> {
  let lines: string[] = [];
  environment.custom.mockImplementation(
    async (factory: StatsFactory): Promise<void> => {
      const component = await factory(
        {
          terminal: { rows: 100 },
          requestRender: vi.fn(),
        } as unknown as Parameters<StatsFactory>[0],
        {} as Parameters<StatsFactory>[1],
        {} as Parameters<StatsFactory>[2],
        vi.fn(),
      );
      lines = component.render(240);
      component.dispose?.();
    },
  );
  await environment.command("pair-stats");
  return lines;
}

beforeEach(() => {
  testSession = randomUUID();
  activeTools = ["read", "pair_programmer_decide"];
  allowedTools = undefined;
  overriddenTools = [];
  lifecycleLog.mockClear();
  realpathPauses.clear();
  matchingCalls.clear();
  statCalls.clear();
  realpathCompletions.clear();
  realpathCalls.clear();
  realpathFinished.clear();
  sourceReadPauses.clear();
  sourceReadCalls.clear();
  sourceReadFinished.clear();
  vi.useFakeTimers();
  vi.mocked(reviewFile).mockReset();
  vi.mocked(isInherited).mockReset();
  vi.mocked(isInherited).mockResolvedValue(false);
  systemOne.mockReset();
  systemOne.mockResolvedValue({ answers: { duplicate: { noul: 0 } } });
});

afterEach(async () => {
  vi.useRealTimers();
  await Promise.all(
    directories
      .splice(0)
      .map((directory) =>
        fsPromises.rm(directory, { recursive: true, force: true }),
      ),
  );
});

it.each(["success", "failed", "timeout", "cancelled"] as const)(
  "accounts for %s reviewer calls without background terminal output",
  async (outcome) => {
    const environment = await setup("pi", false, true);
    environment.notify.mockClear();
    vi.mocked(reviewFile).mockImplementation((request) => {
      request.onModelCall?.({
        stage: "review",
        requestedModel: request.model,
        model: "observed-model",
        provider: "observed-provider",
        outcome,
        durationMs: 15,
        usage: { inputTokens: 11, outputTokens: 2, costUsd: 0.003 },
      });
      return Promise.resolve([]);
    });
    await fsPromises.writeFile(
      path.join(environment.cwd, "private-file.ts"),
      "const privateSource = 'must not log';\n",
    );
    await environment.emit("tool_result", {
      toolName: "write",
      input: { path: "private-file.ts" },
      isError: false,
    });
    await advanceReviews(() => {
      expect(persistedStats(environment.statsEntries).finished).toBe(1);
    });
    const snapshot = persistedStats(environment.statsEntries);
    expect(snapshot.reviews).toMatchObject({ [outcome]: 1 });
    expect(snapshot.usage[0]).toMatchObject({
      model: "observed-model",
      provider: "observed-provider",
      inputTokens: { value: 11, measured: 1 },
      costUsd: { value: 0.003, measured: 1 },
    });
    expect(environment.notify).not.toHaveBeenCalled();
    expect(environment.custom).not.toHaveBeenCalled();
    expect(environment.sendMessage).not.toHaveBeenCalled();
    expect(JSON.stringify(lifecycleLog.mock.calls)).not.toContain(
      "private-file",
    );
    expect(JSON.stringify(lifecycleLog.mock.calls)).not.toContain(
      "must not log",
    );
    expect(JSON.stringify(lifecycleLog.mock.calls)).not.toContain(
      "observed-model",
    );
    const lines = await openStatistics(environment);
    expect(lines.join("\n")).toContain("observed-provider/observed-model");
    await environment.emit("session_shutdown");
  },
);

it("does not acquire baseline or resume activity when shutdown races with journal restoration", async () => {
  const capture = vi.spyOn(changeEvidence, "captureBaseline");
  const environment = await setup("pi", false, true, (_cwd, ctx, emit) => {
    Object.assign(ctx.sessionManager, {
      getBranch: () => {
        void emit("session_shutdown");
        return [];
      },
    });
    return Promise.resolve();
  });
  expect(capture).not.toHaveBeenCalled();
  expect(environment.notify).not.toHaveBeenCalled();
  expect(environment.sendMessage).not.toHaveBeenCalled();
  expect(
    lifecycleLog.mock.calls.some(([event]) => event === "session.start"),
  ).toBe(false);
  capture.mockRestore();
});

it("keeps attribution fail-open while recording its failed call separately from the completed review", async () => {
  const environment = await setup("pi", false, true);
  vi.mocked(reviewFile).mockResolvedValue([
    {
      line: 1,
      title: "Broken call",
      quote: "broken()",
      evidence: "Throws on invocation",
    },
  ]);
  vi.mocked(isInherited).mockImplementation((request) => {
    request.onModelCall?.({
      stage: "attribution",
      requestedModel: "jev-latest",
      outcome: "failed",
      durationMs: 4,
    });
    return Promise.resolve(false);
  });
  await fsPromises.writeFile(
    path.join(environment.cwd, "change.ts"),
    "broken();\n",
  );
  await environment.emit("tool_result", {
    toolName: "write",
    input: { path: "change.ts" },
    isError: false,
  });
  await advanceReviews(() => {
    expect(persistedStats(environment.statsEntries).reviews.success).toBe(1);
  });
  expect(findings(environment.entries).map((finding) => finding.title)).toEqual(
    ["Broken call"],
  );
  expect(persistedStats(environment.statsEntries).usage).toMatchObject([
    { stage: "attribution", outcomes: { failed: 1 }, costUsd: { measured: 0 } },
  ]);
  await environment.emit("session_shutdown");
});

const StatsRecord = z.object({
  data: z.object({
    action: z.string(),
    id: z.string(),
    jobId: z.string().optional(),
    judgment: z.unknown().optional(),
  }),
});

function statsRecords(
  entries: unknown[],
  action: string,
): z.infer<typeof StatsRecord>["data"][] {
  return entries.flatMap((entry) => {
    const parsed = StatsRecord.safeParse(entry);
    return parsed.success && parsed.data.data.action === action
      ? [parsed.data.data]
      : [];
  });
}

function judgedLogs(): unknown[] {
  return lifecycleLog.mock.calls.flatMap((call: unknown[]) =>
    call[0] === "finding.judged" ? [call[1]] : [],
  );
}

it("joins every filter judgment to its job and admitted finding while logging only codes", async () => {
  const environment = await setup("pi", false, true);
  const kept = {
    line: 1,
    title: "Secret title",
    quote: "broken()",
    evidence: "Throws on invocation",
  };
  const unanchored = { ...kept, title: "Other secret" };
  vi.mocked(reviewFile).mockImplementation((request) => {
    request.onJudgment?.({
      stage: "review",
      decision: "drop",
      reason: "quote_mismatch",
      line: 2,
      title: "Dropped secret",
      quote: "secretQuote",
      lineText: "secret line",
      quoteLines: [],
      invalidFields: [],
    });
    return Promise.resolve([kept, unanchored]);
  });
  vi.mocked(isInherited).mockImplementation(({ finding, onJudgment }) => {
    const base = {
      stage: "attribution" as const,
      line: finding.line,
      title: finding.title,
      quote: finding.quote,
    };
    onJudgment?.(
      finding === kept
        ? {
            ...base,
            decision: "keep",
            reason: "judged",
            evidenceStatus: "available",
            evidenceReason: null,
            choice: "introduced",
            confidence: 0.8,
            probabilities: { inherited: 0.1, introduced: 0.8, unknown: 0.1 },
            thresholds: { confidence: 0.95, inherited: 0.95 },
          }
        : {
            ...base,
            decision: "drop",
            reason: "judged",
            evidenceStatus: "available",
            evidenceReason: null,
          },
    );
    return Promise.resolve(finding !== kept);
  });
  await fsPromises.writeFile(
    path.join(environment.cwd, "change.ts"),
    "broken();\n",
  );
  await environment.emit("tool_result", {
    toolName: "write",
    input: { path: "change.ts" },
    isError: false,
  });
  await advanceReviews(() => {
    expect(persistedStats(environment.statsEntries).reviews.success).toBe(1);
  });
  const [admitted] = findings(environment.entries);
  const jobId = statsRecords(environment.statsEntries, "finish")[0]?.id;
  const judgments = statsRecords(environment.statsEntries, "judgment");
  expect(judgments.map((entry) => entry.jobId)).toEqual(
    Array.from({ length: 4 }, () => jobId),
  );
  expect(judgments.map(({ judgment }) => judgment)).toEqual([
    expect.objectContaining({ stage: "review", reason: "quote_mismatch" }),
    expect.objectContaining({
      stage: "attribution",
      decision: "keep",
      findingId: admitted?.id,
      confidence: 0.8,
    }),
    expect.objectContaining({ stage: "attribution", decision: "drop" }),
    expect.objectContaining({
      stage: "dedup",
      decision: "keep",
      reason: "first",
      findingId: admitted?.id,
    }),
  ]);
  expect(judgedLogs()).toMatchObject([
    { jobId, stage: "review", outcome: "drop", reasonCode: "quote_mismatch" },
    {
      jobId,
      stage: "attribution",
      outcome: "keep",
      reasonCode: "judged",
      confidence: 0.8,
      probability: 0.1,
    },
    { jobId, stage: "attribution", outcome: "drop", probability: undefined },
    { jobId, stage: "dedup", outcome: "keep", reasonCode: "first" },
  ]);
  expect(JSON.stringify(judgedLogs())).not.toMatch(/secret/iu);
  await environment.emit("session_shutdown");
});

it("records why reviewer output was rejected before the review fails", async () => {
  const environment = await setup("pi", false, true);
  vi.mocked(reviewFile).mockImplementation((request) => {
    request.onJudgment?.({
      stage: "review",
      decision: "fail",
      reason: "too_many_findings",
      count: 6,
    });
    return Promise.reject(
      new Error("Reviewer returned an invalid findings array"),
    );
  });
  await fsPromises.writeFile(
    path.join(environment.cwd, "change.ts"),
    "broken();\n",
  );
  await environment.emit("tool_result", {
    toolName: "write",
    input: { path: "change.ts" },
    isError: false,
  });
  await advanceReviews(() => {
    expect(persistedStats(environment.statsEntries).reviews.failed).toBe(1);
  });
  expect(
    statsRecords(environment.statsEntries, "judgment").map(
      ({ judgment }) => judgment,
    ),
  ).toEqual([
    {
      stage: "review",
      decision: "fail",
      reason: "too_many_findings",
      count: 6,
    },
  ]);
  expect(judgedLogs()).toMatchObject([
    { stage: "review", outcome: "invalid", reasonCode: "too_many_findings" },
  ]);
  await environment.emit("session_shutdown");
});

it("shows the current review state across toggles and session restoration", async () => {
  const environment = await setup();
  expect(environment.setStatus).toHaveBeenLastCalledWith(
    "pair-programmer",
    "Pair Programmer: on",
  );

  await environment.command("pair-programmer");
  expect(environment.setStatus).toHaveBeenLastCalledWith(
    "pair-programmer",
    "Pair Programmer: off",
  );
  await environment.emit("session_start", { reason: "startup" });
  expect(environment.setStatus).toHaveBeenLastCalledWith(
    "pair-programmer",
    "Pair Programmer: off",
  );

  await environment.command("pair-programmer");
  expect(environment.setStatus).toHaveBeenLastCalledWith(
    "pair-programmer",
    "Pair Programmer: on",
  );
  await environment.emit("session_shutdown");
  expect(environment.setStatus).toHaveBeenLastCalledWith(
    "pair-programmer",
    undefined,
  );
});

it("never wakes the main agent from idle lifecycle events while review is disabled", async () => {
  const environment = await setup("omp", false, true);
  await environment.command("pair-programmer");
  await environment.emit("agent_settled");
  await environment.emit("agent_end");
  expect(environment.sendMessage).not.toHaveBeenCalled();
  expect(reviewFile).not.toHaveBeenCalled();
  await environment.emit("session_shutdown");
});

it("records a reviewer timeout before model startup without inventing a model call", async () => {
  const environment = await setup("pi", false, true);
  vi.mocked(reviewFile).mockRejectedValue(
    new ReviewTimeoutError("process deadline"),
  );
  await fsPromises.writeFile(
    path.join(environment.cwd, "change.ts"),
    "export const x = 1;\n",
  );
  await environment.emit("tool_result", {
    toolName: "write",
    input: { path: "change.ts" },
    isError: false,
  });
  await advanceReviews(() => {
    expect(persistedStats(environment.statsEntries).reviews.timeout).toBe(1);
  });
  expect(persistedStats(environment.statsEntries).usage).toEqual([]);
  await environment.emit("session_shutdown");
});

it("keeps late usage on the originating session after cancellation and session switching", async () => {
  const environment = await setup("omp", false, true);
  const pending = Promise.withResolvers<ProposedFinding[]>();
  vi.mocked(reviewFile).mockImplementation(async (request) => {
    const findings = await pending.promise;
    request.onModelCall?.({
      stage: "review",
      requestedModel: request.model,
      outcome: "cancelled",
      durationMs: 50,
      usage: { inputTokens: 30 },
    });
    return findings;
  });
  await fsPromises.writeFile(
    path.join(environment.cwd, "change.ts"),
    "export const x = 1;\n",
  );
  await environment.emit("tool_result", {
    toolName: "write",
    input: { path: "change.ts" },
    isError: false,
  });
  await advanceReviews(() => {
    expect(reviewFile).toHaveBeenCalledOnce();
  });
  expect((await openStatistics(environment)).join("\n")).toContain("Running 1");
  await environment.emit("session_before_switch");
  const newJournal = environment.activateStatsJournal("new-session");
  await environment.emit("session_switch", { reason: "new" });
  expect(persistedStats(environment.statsEntries)).toMatchObject({
    reviews: { cancelled: 1 },
    incompleteJobs: 1,
  });
  pending.resolve([]);
  await vi.waitFor(() => {
    expect(vi.mocked(reviewFile).mock.settledResults[0]?.type).toBe(
      "fulfilled",
    );
  });

  expect(persistedStats(environment.statsEntries)).toMatchObject({
    incompleteJobs: 1,
    usage: [],
  });
  expect(newJournal).toEqual([]);
  expect((await openStatistics(environment)).join("\n")).toContain(
    "No finalized extension model calls",
  );
  environment.activateStatsJournal(testSession);
  await environment.emit("session_switch", { reason: "resume" });
  await vi.waitFor(() => {
    expect(persistedStats(environment.statsEntries).incompleteJobs).toBe(0);
  });
  expect(
    persistedStats(environment.statsEntries).usage[0]?.inputTokens.value,
  ).toBe(30);
  expect(newJournal).toEqual([]);
  const resumed = (await openStatistics(environment)).join("\n");
  expect(resumed).toContain("Cancelled 1");
  expect(resumed).toContain("30 (complete 1/1)");
  expect(environment.sendMessage).not.toHaveBeenCalled();
  await environment.emit("session_shutdown");
});

it("rebinds late origin usage after Pi replaces and reloads extension factories", async () => {
  const old = await setup("pi", false, true);
  const pending = Promise.withResolvers<ProposedFinding[]>();
  vi.mocked(reviewFile).mockImplementation(async (request) => {
    const findings = await pending.promise;
    request.onModelCall?.({
      stage: "review",
      requestedModel: request.model,
      outcome: "cancelled",
      durationMs: 10,
      usage: { inputTokens: 23 },
    });
    return findings;
  });
  await fsPromises.writeFile(
    path.join(old.cwd, "change.ts"),
    "export const x = 1;\n",
  );
  await old.emit("tool_result", {
    toolName: "write",
    input: { path: "change.ts" },
    isError: false,
  });
  await advanceReviews(() => {
    expect(reviewFile).toHaveBeenCalledOnce();
  });
  await old.emit("session_before_switch");
  await old.emit("session_shutdown");
  const other = await setup("pi", false, true, (_cwd, ctx) => {
    Object.assign(ctx.sessionManager, {
      getHeader: () => ({ id: "other-session" }),
    });
    return Promise.resolve();
  });
  pending.resolve([]);
  await vi.waitFor(() => {
    expect(vi.mocked(reviewFile).mock.settledResults[0]?.type).toBe(
      "fulfilled",
    );
  });
  expect(persistedStats(old.statsEntries)).toMatchObject({
    incompleteJobs: 1,
    usage: [],
  });
  expect(other.statsEntries).toEqual([]);
  await other.emit("session_shutdown");
  const resumed = await setup("pi", false, true, (_cwd, ctx) => {
    Object.assign(ctx.sessionManager, { getEntries: () => old.statsEntries });
    return Promise.resolve();
  });
  expect(
    persistedStats([...old.statsEntries, ...resumed.statsEntries]),
  ).toMatchObject({
    incompleteJobs: 0,
    reviews: { cancelled: 1 },
    usage: [{ inputTokens: { value: 23, measured: 1 } }],
  });
  expect(other.statsEntries).toEqual([]);
  expect(resumed.sendMessage).not.toHaveBeenCalled();
  await resumed.emit("session_shutdown");
});

it("counts a recovered reviewer job as completed while retaining both model call outcomes", async () => {
  const environment = await setup("pi", false, true);
  vi.mocked(reviewFile).mockImplementation((request) => {
    for (const outcome of ["failed", "success"] as const)
      request.onModelCall?.({
        stage: "review",
        requestedModel: request.model,
        outcome,
        durationMs: 5,
        usage: { inputTokens: 2 },
      });
    return Promise.resolve([]);
  });
  await fsPromises.writeFile(
    path.join(environment.cwd, "change.ts"),
    "export const x = 1;\n",
  );
  await environment.emit("tool_result", {
    toolName: "write",
    input: { path: "change.ts" },
    isError: false,
  });
  await advanceReviews(() => {
    expect(persistedStats(environment.statsEntries).reviews.success).toBe(1);
  });
  expect(persistedStats(environment.statsEntries)).toMatchObject({
    reviews: { failed: 0 },
    usage: [
      {
        calls: 2,
        outcomes: { failed: 1, success: 1 },
        inputTokens: { value: 4, measured: 2 },
      },
    ],
  });
  await environment.emit("session_shutdown");
});

it.each(["changed", "invalid", "unavailable"] as const)(
  "guards asynchronous accounting when the journal manager becomes %s",
  async (mode) => {
    let managerState = "valid";
    const environment = await setup("pi", false, true, (_cwd, ctx) => {
      Object.assign(ctx.sessionManager, {
        getSessionId: () => {
          if (managerState === "invalid") throw new Error("replaced context");
          if (managerState === "changed") return "another-journal";
          return managerState === "unavailable" ? undefined : testSession;
        },
        getHeader: () =>
          managerState === "unavailable" ? undefined : { id: testSession },
      });
      return Promise.resolve();
    });
    const pending = Promise.withResolvers<ProposedFinding[]>();
    vi.mocked(reviewFile).mockImplementation(async (request) => {
      const result = await pending.promise;
      request.onModelCall?.({
        stage: "review",
        requestedModel: request.model,
        outcome: "success",
        durationMs: 1,
        usage: { inputTokens: 19 },
      });
      return result;
    });
    await fsPromises.writeFile(
      path.join(environment.cwd, "change.ts"),
      "export const x = 1;\n",
    );
    await environment.emit("tool_result", {
      toolName: "write",
      input: { path: "change.ts" },
      isError: false,
    });
    await advanceReviews(() => {
      expect(reviewFile).toHaveBeenCalledOnce();
    });
    managerState = mode;
    pending.resolve([]);
    await vi.waitFor(() => {
      expect(vi.mocked(reviewFile).mock.settledResults[0]?.type).toBe(
        "fulfilled",
      );
    });
    if (mode !== "unavailable")
      expect(persistedStats(environment.statsEntries)).toMatchObject({
        incompleteJobs: 1,
        usage: [],
      });
    managerState = "valid";
    await environment.emit("session_start", { reason: "resume" });
    await vi.waitFor(() => {
      expect(persistedStats(environment.statsEntries)).toMatchObject({
        incompleteJobs: 0,
        usage: [{ inputTokens: { value: 19, measured: 1 } }],
      });
    });
    await environment.emit("session_shutdown");
  },
);

it("keeps the original journal writable when a pre-switch event is followed by a cancelled switch", async () => {
  const environment = await setup("pi", false, true);
  const pending = Promise.withResolvers<ProposedFinding[]>();
  vi.mocked(reviewFile).mockImplementation(async (request) => {
    const result = await pending.promise;
    request.onModelCall?.({
      stage: "review",
      requestedModel: request.model,
      outcome: request.signal.aborted ? "cancelled" : "success",
      durationMs: 5,
      usage: { inputTokens: 7 },
    });
    return result;
  });
  const file = path.join(environment.cwd, "change.ts");
  await fsPromises.writeFile(file, "export const x = 1;\n");
  await environment.emit("tool_result", {
    toolName: "write",
    input: { path: file },
    isError: false,
  });
  await advanceReviews(() => {
    expect(reviewFile).toHaveBeenCalledOnce();
  });
  await environment.emit("session_before_switch");
  pending.resolve([]);
  await vi.waitFor(() => {
    expect(persistedStats(environment.statsEntries).incompleteJobs).toBe(0);
  });
  expect(
    persistedStats(environment.statsEntries).usage[0]?.inputTokens.value,
  ).toBe(7);
  await fsPromises.writeFile(file, "export const x = 2;\n");
  await environment.emit("tool_result", {
    toolName: "write",
    input: { path: file },
    isError: false,
  });
  await advanceReviews(() => {
    expect(persistedStats(environment.statsEntries).reviews.success).toBe(1);
  });
  expect(
    persistedStats(environment.statsEntries).usage[0]?.inputTokens.value,
  ).toBe(14);
  await environment.emit("session_shutdown");
});

it("restores selected-branch findings without rewinding session-incurred review activity", async () => {
  const environment = await setup("pi", false, true);
  vi.mocked(reviewFile).mockResolvedValue([
    {
      line: 1,
      title: "Fault",
      quote: "broken()",
      evidence: "Fails on invocation",
    },
  ]);
  await fsPromises.writeFile(
    path.join(environment.cwd, "change.ts"),
    "broken();\n",
  );
  await environment.emit("tool_result", {
    toolName: "write",
    input: { path: "change.ts" },
    isError: false,
  });
  await advanceReviews(() => {
    expect(findings(environment.entries)).toHaveLength(1);
  });
  await environment.emit("turn_end");
  const branchPoint = [...environment.entries];
  const finding = findings(environment.entries)[0];
  if (finding === undefined) throw new Error("missing finding");
  await environment.decide("decision", {
    findingId: finding.id,
    decision: "accept",
    reason: "confirmed",
  });
  expect((await openStatistics(environment)).join("\n")).toContain(
    "Accepted 1",
  );
  Object.assign(environment.ctx.sessionManager, {
    getBranch: () => branchPoint,
  });
  await environment.emit("session_tree");
  const snapshot = (await openStatistics(environment)).join("\n");
  expect(snapshot).toContain("Accepted 0");
  expect(snapshot).toContain("awaiting decision 1");
  expect(snapshot).toContain("completed 1");
  await environment.emit("session_shutdown");
});

it("keeps review behavior and in-memory accounting when diagnostic persistence is unavailable", async () => {
  const environment = await setup("pi", false, true);
  environment.notify.mockClear();
  environment.failEntry(new Error("private filesystem details"));
  vi.mocked(reviewFile).mockImplementation((request) => {
    request.onModelCall?.({
      stage: "review",
      requestedModel: request.model,
      outcome: "success",
      durationMs: 10,
    });
    return Promise.resolve([]);
  });
  await fsPromises.writeFile(
    path.join(environment.cwd, "change.ts"),
    "export const ok = 1;\n",
  );
  await environment.emit("tool_result", {
    toolName: "write",
    input: { path: "change.ts" },
    isError: false,
  });
  await advanceReviews(() => {
    expect(lifecycleLog).toHaveBeenCalledWith(
      "review.finished",
      expect.objectContaining({ outcome: "success" }),
    );
  });
  const snapshot = (await openStatistics(environment)).join("\n");
  expect(snapshot).toContain("completed 1");
  expect(snapshot).toContain("Storage unavailable for 3 record(s)");
  expect(environment.notify).not.toHaveBeenCalled();
  expect(JSON.stringify(lifecycleLog.mock.calls)).not.toContain(
    "private filesystem details",
  );
  environment.failEntry();
  await environment.emit("session_shutdown");
});

const inheritedSource = [
  "export function displayProfile(user: { name: string } | null) {",
  "  const normalized = user.name.trim().toLowerCase();",
  "  return `Profile display name: ${normalized}`;",
  "}",
  "displayProfile(null);",
  "",
].join("\n");
const inheritedProposal: ProposedFinding = {
  line: 2,
  title: "Inherited null dereference",
  quote: "user.name",
  evidence: "Calling displayProfile(null) throws before rendering the profile",
};

it("starts every reviewer at once and separates attribution and deduplication without adding model context", async () => {
  const environment = await setup("pi", false, false, async (cwd) => {
    await fsPromises.writeFile(
      path.join(cwd, "pair-programmer.reviewers.json"),
      JSON.stringify({
        reviewers: [0, 1, 2].map((index) => ({
          model: "current",
          prompt: `private-prompt-${String(index)}`,
          include: ["**/*"],
          exclude: [],
        })),
      }),
    );
  });
  const reviews = Array.from({ length: 3 }, () =>
    Promise.withResolvers<ProposedFinding[]>(),
  );
  const attributions = Array.from({ length: 2 }, () =>
    Promise.withResolvers<boolean>(),
  );
  let reviewIndex = 0;
  let attributionIndex = 0;
  vi.mocked(reviewFile).mockImplementation(async () => {
    const pending = reviews[reviewIndex++];
    if (pending === undefined) throw new Error("Unexpected review");
    return await pending.promise;
  });
  vi.mocked(isInherited).mockImplementation(async () => {
    const pending = attributions[attributionIndex++];
    if (pending === undefined) throw new Error("Unexpected attribution");
    return await pending.promise;
  });
  await fsPromises.writeFile(
    path.join(environment.cwd, "change.ts"),
    inheritedSource,
  );
  await environment.emit("tool_result", {
    toolName: "write",
    input: { path: "change.ts" },
    isError: false,
  });
  await advanceReviews(() => {
    expect(reviewFile).toHaveBeenCalledTimes(3);
  });
  reviews[0]?.resolve([inheritedProposal]);
  await vi.waitFor(() => {
    expect(isInherited).toHaveBeenCalledTimes(1);
  });
  reviews[1]?.resolve([inheritedProposal]);
  await vi.waitFor(() => {
    expect(isInherited).toHaveBeenCalledTimes(2);
  });
  attributions[0]?.resolve(false);
  await vi.waitFor(() => {
    expect(findings(environment.entries)).toHaveLength(1);
  });
  attributions[1]?.resolve(false);
  reviews[2]?.resolve([]);
  await vi.waitFor(() => {
    expect(findings(environment.entries)).toHaveLength(2);
  });
  expect(environment.sendMessage).not.toHaveBeenCalled();
  expect(environment.notify).not.toHaveBeenCalled();
  expect(
    await environment.emit("context", {
      messages: [{ role: "user", content: "Continue" }],
    }),
  ).toBeUndefined();
  await environment.emit("before_agent_start");
  expect(environment.sendMessage).toHaveBeenCalledOnce();
  for (const finding of findings(environment.entries))
    expect(environment.sendMessage.mock.calls[0]?.[0].content).toContain(
      finding.id,
    );
  await environment.emit("session_shutdown");
});

it("delivers a finding once when concurrent reviewers report it before either stores", async () => {
  const environment = await setup();
  systemOne.mockResolvedValue({ answers: { duplicate: { noul: 1 } } });
  vi.mocked(reviewFile).mockResolvedValue([inheritedProposal]);
  await fsPromises.writeFile(
    path.join(environment.cwd, "change.ts"),
    inheritedSource,
  );
  await environment.emit("tool_result", {
    toolName: "write",
    input: { path: "change.ts" },
    isError: false,
  });
  await advanceReviews(() => {
    expect(systemOne.mock.settledResults[0]?.type).toBe("fulfilled");
  });
  expect(findings(environment.entries)).toHaveLength(1);
  await environment.emit("turn_end");
  await environment.emit("tool_call", { toolName: "bash", input: {} });
  expect(environment.sendMessage).toHaveBeenCalledOnce();
  expect(
    environment.entries.flatMap((entry) =>
      entry.data.action === "deliver" ? (entry.data.ids ?? []) : [],
    ),
  ).toEqual([findings(environment.entries)[0]?.id]);
  await environment.emit("session_shutdown");
});

it.each(["pi", "omp"] as const)(
  "%s wakes an idle agent once for a burst of completions",
  async (host) => {
    const environment = await setup(host);
    environment.isIdle.mockReturnValue(true);
    const reviews = Array.from({ length: 4 }, () =>
      Promise.withResolvers<ProposedFinding[]>(),
    );
    let index = 0;
    vi.mocked(reviewFile).mockImplementation(
      () => reviews[index++]?.promise ?? Promise.resolve([]),
    );
    for (const name of ["first.ts", "second.ts"]) {
      await fsPromises.writeFile(
        path.join(environment.cwd, name),
        "export const value = 1;\n",
      );
      await environment.emit("tool_result", {
        toolName: "write",
        input: { path: name },
        isError: false,
      });
    }
    await advanceReviews(() => {
      expect(reviewFile).toHaveBeenCalledTimes(4);
    });
    for (const [position, review] of reviews.entries())
      review.resolve([
        {
          line: 1,
          title: `Issue ${String(position)}`,
          quote: "value",
          evidence: "Concrete consequence",
        },
      ]);
    await vi.waitFor(() => {
      expect(findings(environment.entries)).toHaveLength(4);
    });
    expect(environment.sendMessage).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(300);
    await environment.emit("agent_settled");
    expect(environment.sendMessage).toHaveBeenCalledOnce();
    expect(environment.sendMessage.mock.calls[0]?.[1]).toEqual(
      host === "pi"
        ? { triggerTurn: true }
        : { deliverAs: "nextTurn", triggerTurn: true },
    );
    for (const finding of findings(environment.entries))
      expect(environment.sendMessage.mock.calls[0]?.[0].content).toContain(
        finding.id,
      );
    vi.mocked(reviewFile).mockResolvedValue([
      { line: 1, title: "Later", quote: "value", evidence: "Next burst" },
    ]);
    await fsPromises.writeFile(
      path.join(environment.cwd, "second.ts"),
      "export const value = 2;\n",
    );
    await environment.emit("tool_result", {
      toolName: "edit",
      input: { path: "second.ts" },
      isError: false,
    });
    await environment.emit("agent_start");
    await advanceReviews(() => {
      expect(reviewFile).toHaveBeenCalledTimes(6);
    });
    await vi.advanceTimersByTimeAsync(1000);
    expect(environment.sendMessage).toHaveBeenCalledOnce();
    await environment.emit("session_shutdown");
  },
);

it("defers completions of a busy agent to the next boundary and wakes when its run settles", async () => {
  const environment = await setup("pi");
  vi.mocked(reviewFile).mockResolvedValue([inheritedProposal]);
  await fsPromises.writeFile(
    path.join(environment.cwd, "change.ts"),
    inheritedSource,
  );
  await environment.emit("tool_result", {
    toolName: "write",
    input: { path: "change.ts" },
    isError: false,
  });
  await advanceReviews(() => {
    expect(findings(environment.entries)).toHaveLength(2);
  });
  await vi.advanceTimersByTimeAsync(300);
  expect(environment.sendMessage).not.toHaveBeenCalled();
  await environment.emit("turn_end");
  expect(environment.sendMessage).toHaveBeenLastCalledWith(
    expect.objectContaining({ customType: "pair-programmer-findings" }),
    { deliverAs: "nextTurn", triggerTurn: false },
  );
  environment.isIdle.mockReturnValue(true);
  await environment.emit("agent_settled");
  expect(environment.sendMessage).toHaveBeenCalledTimes(2);
  expect(environment.sendMessage).toHaveBeenLastCalledWith(
    expect.objectContaining({ customType: "pair-programmer-findings" }),
    { triggerTurn: true },
  );
  await environment.emit("agent_start");
  await environment.emit("agent_settled");
  expect(environment.sendMessage).toHaveBeenCalledTimes(2);
  await environment.emit("session_shutdown");
});

it("does not wake an idle agent for findings superseded before the wake", async () => {
  const environment = await setup("pi");
  environment.isIdle.mockReturnValue(true);
  const file = path.join(environment.cwd, "change.ts");
  await fsPromises.writeFile(file, inheritedSource);
  vi.mocked(reviewFile).mockResolvedValue([inheritedProposal]);
  await environment.emit("tool_result", {
    toolName: "write",
    input: { path: file },
    isError: false,
  });
  await vi.advanceTimersByTimeAsync(150);
  await vi.waitFor(() => {
    expect(findings(environment.entries)).toHaveLength(2);
  });
  vi.mocked(reviewFile).mockResolvedValue([]);
  await fsPromises.writeFile(file, "export const fixed = true;\n");
  await environment.emit("tool_result", {
    toolName: "edit",
    input: { path: file },
    isError: false,
  });
  await vi.advanceTimersByTimeAsync(130);
  await vi.waitFor(() => {
    expect(reviewFile).toHaveBeenCalledTimes(4);
  });
  await vi.advanceTimersByTimeAsync(1000);
  expect(environment.sendMessage).not.toHaveBeenCalled();
  await environment.emit("session_shutdown");
});

it("does not wake an agent that already saw its outstanding findings", async () => {
  const environment = await setup("pi");
  vi.mocked(reviewFile).mockResolvedValue([inheritedProposal]);
  await fsPromises.writeFile(
    path.join(environment.cwd, "change.ts"),
    inheritedSource,
  );
  await environment.emit("tool_result", {
    toolName: "write",
    input: { path: "change.ts" },
    isError: false,
  });
  await advanceReviews(() => {
    expect(findings(environment.entries)).toHaveLength(2);
  });
  await environment.emit("before_agent_start");
  const [message] = environment.sendMessage.mock.calls[0] ?? [];
  await environment.emit("context", {
    messages: [{ ...message, role: "custom" }],
  });
  environment.isIdle.mockReturnValue(true);
  await environment.emit("agent_settled");
  expect(environment.sendMessage).toHaveBeenCalledOnce();
  await environment.emit("tool_call", { toolName: "bash", input: {} });
  expect(environment.sendMessage).toHaveBeenCalledOnce();
  await environment.emit("session_shutdown");
});

it.each([
  { willContinue: true, wakes: false },
  { willContinue: false, wakes: true },
  { willContinue: undefined, wakes: true },
])(
  "OMP wakes at a final agent end ($willContinue) even before reporting idle",
  async ({ willContinue, wakes }) => {
    const environment = await setup("omp");
    vi.mocked(reviewFile).mockResolvedValue([inheritedProposal]);
    await fsPromises.writeFile(
      path.join(environment.cwd, "change.ts"),
      inheritedSource,
    );
    await environment.emit("tool_result", {
      toolName: "write",
      input: { path: "change.ts" },
      isError: false,
    });
    await advanceReviews(() => {
      expect(findings(environment.entries)).toHaveLength(2);
    });
    await environment.emit("agent_end", { messages: [], willContinue });
    expect(environment.sendMessage.mock.calls).toEqual(
      wakes
        ? [
            [
              expect.objectContaining({
                customType: "pair-programmer-findings",
              }),
              { deliverAs: "nextTurn", triggerTurn: true },
            ],
          ]
        : [],
    );
    await environment.emit("session_shutdown");
  },
);

it("treats a stale host context as busy and ignores Pi agent end", async () => {
  const environment = await setup("pi");
  environment.isIdle.mockImplementation(() => {
    throw new Error("stale extension context");
  });
  vi.mocked(reviewFile).mockResolvedValue([inheritedProposal]);
  await fsPromises.writeFile(
    path.join(environment.cwd, "change.ts"),
    inheritedSource,
  );
  await environment.emit("tool_result", {
    toolName: "write",
    input: { path: "change.ts" },
    isError: false,
  });
  await advanceReviews(() => {
    expect(findings(environment.entries)).toHaveLength(2);
  });
  await vi.advanceTimersByTimeAsync(1000);
  await environment.emit("agent_end", { messages: [] });
  await environment.emit("agent_settled");
  environment.isIdle.mockReturnValue(true);
  await environment.command("pair-programmer");
  await environment.emit("agent_settled");
  expect(environment.sendMessage).not.toHaveBeenCalled();
  await environment.emit("session_shutdown");
});

it("cancels every in-flight reviewer on disable, whether it rejects or resolves late", async () => {
  const environment = await setup("pi", false, false, async (cwd) => {
    await fsPromises.writeFile(
      path.join(cwd, "pair-programmer.reviewers.json"),
      JSON.stringify({
        reviewers: [0, 1, 2].map((index) => ({
          model: "current",
          prompt: `Review criterion ${String(index)}`,
          include: ["**/*"],
          exclude: [],
        })),
      }),
    );
  });
  const pending = Promise.withResolvers<ProposedFinding[]>();
  vi.mocked(reviewFile)
    .mockImplementationOnce(({ signal }) => {
      const cancelled = Promise.withResolvers<ProposedFinding[]>();
      signal.addEventListener(
        "abort",
        () => {
          cancelled.reject(new DOMException("Reviewer aborted", "AbortError"));
        },
        { once: true },
      );
      return cancelled.promise;
    })
    .mockReturnValue(pending.promise);
  await fsPromises.writeFile(
    path.join(environment.cwd, "change.ts"),
    inheritedSource,
  );
  await environment.emit("tool_result", {
    toolName: "write",
    input: { path: "change.ts" },
    isError: false,
  });
  await advanceReviews(() => {
    expect(reviewFile).toHaveBeenCalledTimes(3);
  });
  await environment.command("pair-programmer");
  expect(
    vi
      .mocked(reviewFile)
      .mock.calls.every(([request]) => request.signal.aborted),
  ).toBe(true);
  pending.resolve([inheritedProposal]);
  await vi.advanceTimersByTimeAsync(0);
  await environment.emit("turn_end");
  await environment.emit("before_agent_start");
  expect(reviewFile).toHaveBeenCalledTimes(3);
  expect(findings(environment.entries)).toEqual([]);
  expect(environment.sendMessage).not.toHaveBeenCalled();
  await environment.emit("session_shutdown");
});

it("aborts baseline acquisition on shutdown and ignores its late completion", async () => {
  const environment = await setup("omp", false, true);
  const delayed = Promise.withResolvers<changeEvidence.BaselineCapture>();
  const capture = vi
    .spyOn(changeEvidence, "captureBaseline")
    .mockReturnValueOnce(delayed.promise);
  Object.assign(environment.ctx.sessionManager, {
    getHeader: () => ({ id: "capturing-session" }),
    getEntries: () => [],
  });
  const starting = environment.emit("session_start", { reason: "new" });
  await vi.waitFor(() => {
    expect(capture).toHaveBeenCalledOnce();
  });
  await environment.emit("session_shutdown");
  expect(capture.mock.calls[0]?.[1]?.aborted).toBe(true);
  delayed.resolve(await changeEvidence.captureBaseline(environment.cwd));
  await starting;
  expect(reviewFile).not.toHaveBeenCalled();
  expect(environment.sendMessage).not.toHaveBeenCalled();
  capture.mockRestore();
});

it("stores no finding and holds no coding when evidence building fails", async () => {
  const environment = await setup("pi", false, true);
  const evidence = vi
    .spyOn(changeEvidence, "buildChangeEvidence")
    .mockImplementation(() => {
      throw new Error("Evidence unavailable");
    });
  vi.mocked(reviewFile).mockResolvedValue([inheritedProposal]);
  await fsPromises.writeFile(
    path.join(environment.cwd, "change.ts"),
    inheritedSource,
  );
  await environment.emit("tool_result", {
    toolName: "write",
    input: { path: "change.ts" },
    isError: false,
  });
  await advanceReviews(() => {
    expect(evidence).toHaveBeenCalledOnce();
  });
  await vi.advanceTimersByTimeAsync(150);
  expect(isInherited).not.toHaveBeenCalled();

  expect(findings(environment.entries)).toEqual([]);
  expect(
    await environment.emit("tool_call", { toolName: "bash" }),
  ).toBeUndefined();
  evidence.mockRestore();
  await environment.emit("session_shutdown");
});

it.each(["pi", "omp"] as const)(
  "%s filters inherited committed and dirty moves but keeps generated code and uncertain findings",
  async (host) => {
    const environment = await setup(host, false, true, async (cwd) => {
      await promisify(execFile)("git", ["init", "--quiet"], { cwd });
      await Promise.all(
        Array.from({ length: 80 }, (_, index) =>
          fsPromises.writeFile(
            path.join(cwd, `filler-${String(index)}.ts`),
            `export const filler = "${"x".repeat(60_000)}";\n`,
          ),
        ),
      );
      await fsPromises.writeFile(
        path.join(cwd, "committed.ts"),
        inheritedSource,
      );
      await fsPromises.writeFile(
        path.join(cwd, "dirty.ts"),
        "export const safe = true;\n",
      );
      await promisify(execFile)("git", ["add", "."], { cwd });
      await promisify(execFile)(
        "git",
        [
          "-c",
          "user.name=Test",
          "-c",
          "user.email=test@example.invalid",
          "commit",
          "--quiet",
          "-m",
          "Baseline",
        ],
        { cwd },
      );
      await fsPromises.writeFile(
        path.join(cwd, "dirty.ts"),
        inheritedSource.replaceAll("displayProfile", "displayDirtyProfile"),
      );
      await fsPromises.writeFile(
        path.join(cwd, "untracked.ts"),
        inheritedSource.replaceAll("displayProfile", "displayUntrackedProfile"),
      );
    });
    vi.mocked(reviewFile).mockResolvedValue([
      inheritedProposal,
      {
        ...inheritedProposal,
        title: "Uncertain consequence",
        quote: "user.name",
      },
    ]);
    vi.mocked(isInherited).mockImplementation(({ finding, evidence }) =>
      Promise.resolve(
        evidence.status === "available" &&
          finding.title === "Inherited null dereference",
      ),
    );
    for (const original of ["committed", "dirty", "untracked"]) {
      const source = await fsPromises.readFile(
        path.join(environment.cwd, `${original}.ts`),
        "utf8",
      );
      await fsPromises.rm(path.join(environment.cwd, `${original}.ts`));
      const moved = path.join(environment.cwd, `${original}-moved.ts`);
      await fsPromises.writeFile(moved, source);
      await environment.emit("tool_result", {
        toolName: "write",
        input: { path: moved },
        isError: false,
      });
    }
    await advanceReviews(() => {
      expect(
        findings(environment.entries).map((finding) => finding.title),
      ).toEqual(Array.from({ length: 3 }, () => "Uncertain consequence"));
    });
    await environment.command("pair-programmer");
    const generated = path.join(environment.cwd, "generated.ts");
    await fsPromises.writeFile(
      generated,
      inheritedSource.replaceAll("displayProfile", "generatedProfile"),
    );
    await environment.command("pair-programmer");
    await fsPromises.rename(
      generated,
      path.join(environment.cwd, "generated-moved.ts"),
    );
    await environment.emit("tool_result", {
      toolName: "write",
      input: { path: "generated-moved.ts" },
      isError: false,
    });
    await advanceReviews(() => {
      expect(
        findings(environment.entries).some(
          (finding) =>
            finding.file === "generated-moved.ts" &&
            finding.title === inheritedProposal.title,
        ),
      ).toBe(true);
    });
    await environment.emit("turn_end");
    for (const finding of findings(environment.entries).filter(
      (entry) => entry.file !== "generated-moved.ts",
    )) {
      expect(finding.title).toBe("Uncertain consequence");
    }
    expect(JSON.stringify(environment.sendMessage.mock.calls)).toContain(
      "Uncertain consequence",
    );
    await environment.emit("session_shutdown");
  },
);

it.each(["revision", "off", "shutdown"] as const)(
  "discards attribution completing after %s without holding coding",
  async (change) => {
    const environment = await setup("pi", false, true);
    const file = path.join(environment.cwd, "change.ts");
    await fsPromises.writeFile(file, inheritedSource);
    vi.mocked(reviewFile).mockResolvedValue([inheritedProposal]);
    const judgment = Promise.withResolvers<boolean>();
    vi.mocked(isInherited).mockReturnValueOnce(judgment.promise);
    await environment.emit("tool_result", {
      toolName: "write",
      input: { path: file },
      isError: false,
    });
    await advanceReviews(() => {
      expect(isInherited).toHaveBeenCalledOnce();
    });
    expect(
      await environment.emit("tool_call", { toolName: "bash" }),
    ).toBeUndefined();
    if (change === "revision")
      await fsPromises.writeFile(file, "export const fixed = true;\n");
    else if (change === "off") await environment.command("pair-programmer");
    else await environment.emit("session_shutdown");
    judgment.resolve(false);
    await vi.waitFor(() => {
      expect(vi.mocked(isInherited).mock.settledResults[0]?.type).toBe(
        "fulfilled",
      );
    });
    await vi.advanceTimersByTimeAsync(150);
    expect(findings(environment.entries)).toEqual([]);

    await environment.emit("session_shutdown");
  },
);

it.each([
  "resume",
  "fork",
  "history",
  "missing-header",
  "null-header",
  "missing-entries",
  "parent",
] as const)(
  "keeps attribution unknown on %s rather than rebaselining generated work",
  async (mode) => {
    const environment = await setup("omp", false, true);
    const file = path.join(environment.cwd, "change.ts");
    await fsPromises.writeFile(file, inheritedSource);
    const header = {
      id: "different-session",
      parentSession: mode === "parent" ? "parent" : undefined,
    };
    Object.assign(environment.ctx.sessionManager, {
      getHeader:
        mode === "missing-header"
          ? undefined
          : () => (mode === "null-header" ? null : header),
      getEntries:
        mode === "missing-entries"
          ? undefined
          : () => (mode === "history" ? [{ type: "message" }] : []),
    });
    await environment.emit(
      mode === "fork" ? "session_branch" : "session_switch",
      {
        reason: ["resume", "fork"].includes(mode) ? mode : "new",
      },
    );
    vi.mocked(reviewFile).mockResolvedValue([inheritedProposal]);
    vi.mocked(isInherited).mockImplementation(({ evidence }) =>
      Promise.resolve(evidence.status === "available"),
    );
    await environment.emit("tool_result", {
      toolName: "edit",
      input: { path: file },
      isError: false,
    });
    await advanceReviews(() => {
      expect(findings(environment.entries)).toHaveLength(1);
    });
    await environment.emit("turn_end");
    expect(environment.sendMessage).toHaveBeenCalledOnce();
    await environment.emit("session_shutdown");
  },
);

it.each([
  {
    label: "model metadata",
    history: [{ type: "model_change" }, { type: "service_tier_change" }],
    inherited: true,
  },
  {
    label: "review journal",
    history: [
      {
        type: "custom",
        customType: "pair-programmer",
        data: { stage: "baseline" },
      },
    ],
    inherited: false,
  },
  {
    label: "coding messages",
    history: [
      { type: "message", message: { role: "assistant" } },
      { type: "message", message: { role: "toolResult" } },
    ],
    inherited: false,
  },
])(
  "only treats safe metadata as fresh when history contains $label",
  async ({ history, inherited }) => {
    const environment = await setup("omp", false, true, async (cwd, ctx) => {
      await fsPromises.writeFile(path.join(cwd, "change.ts"), inheritedSource);
      Object.assign(ctx.sessionManager, { getEntries: () => history });
    });
    await fsPromises.writeFile(
      path.join(environment.cwd, "change.ts"),
      `${inheritedSource}// task edit\n`,
    );
    vi.mocked(reviewFile).mockResolvedValue([inheritedProposal]);
    vi.mocked(isInherited).mockImplementation(({ evidence }) =>
      Promise.resolve(evidence.status === "available"),
    );
    await environment.emit("tool_result", {
      toolName: "edit",
      input: { path: "change.ts" },
      isError: false,
    });
    await advanceReviews(() => {
      expect(vi.mocked(isInherited).mock.settledResults[0]?.type).toBe(
        "fulfilled",
      );
      expect(findings(environment.entries)).toHaveLength(inherited ? 0 : 1);
    });
    await environment.emit("session_shutdown");
  },
);

it("starts a new OMP baseline from metadata-only history and preserves it on repeated starts", async () => {
  const environment = await setup("omp", false, true);
  const file = path.join(environment.cwd, "change.ts");
  await fsPromises.writeFile(file, inheritedSource);
  Object.assign(environment.ctx.sessionManager, {
    getHeader: () => ({ id: "new-session" }),
    getEntries: () => [
      { type: "model_change" },
      { type: "thinking_level_change" },
    ],
  });
  await environment.emit("session_switch", { reason: "new" });
  await fsPromises.writeFile(
    file,
    `${inheritedSource}// changed after capture\n`,
  );
  await environment.emit("session_start");
  vi.mocked(reviewFile).mockResolvedValue([inheritedProposal]);
  vi.mocked(isInherited).mockImplementation(({ evidence }) =>
    Promise.resolve(evidence.before?.source === inheritedSource),
  );
  await environment.emit("tool_result", {
    toolName: "edit",
    input: { path: file },
    isError: false,
  });
  await advanceReviews(() => {
    expect(vi.mocked(isInherited).mock.settledResults[0]?.type).toBe(
      "fulfilled",
    );
  });
  expect(findings(environment.entries)).toEqual([]);
  await environment.emit("session_shutdown");
});

it("still asks Jev about a pre-existing block the reviewer saw only inside an approximate change region", async () => {
  const side = (label: string): string[] =>
    Array.from(
      { length: 300 },
      (_, index) => `const ${label}${String(index)} = ${String(index)};`,
    );
  const block = inheritedSource.trimEnd().split("\n");
  const taskStart = [...side("oldHead"), ...block, ...side("oldTail")];
  const current = [...side("newHead"), ...block, ...side("newTail")];
  const environment = await setup("omp", false, true, async (cwd) => {
    await fsPromises.writeFile(
      path.join(cwd, "change.ts"),
      `${taskStart.join("\n")}\n`,
    );
  });
  await fsPromises.writeFile(
    path.join(environment.cwd, "change.ts"),
    `${current.join("\n")}\n`,
  );
  vi.mocked(reviewFile).mockImplementation(({ changes }) =>
    Promise.resolve(
      changes.status === "approximate"
        ? [{ ...inheritedProposal, line: 302 }]
        : [],
    ),
  );
  const actual = await vi.importActual<{ isInherited: typeof isInherited }>(
    "../src/review-runner.js",
  );
  vi.mocked(isInherited).mockImplementation(actual.isInherited);
  systemOne.mockResolvedValue({
    answers: {
      category: {
        choice: "inherited",
        confidence: 0.95,
        probabilities: { inherited: 0.95, introduced: 0.05, unknown: 0 },
      },
    },
  });
  await environment.emit("tool_result", {
    toolName: "edit",
    input: { path: "change.ts" },
    isError: false,
  });
  await advanceReviews(() => {
    expect(vi.mocked(isInherited).mock.settledResults[0]?.type).toBe(
      "fulfilled",
    );
  });
  expect(systemOne.mock.calls).toMatchObject([[{ state: { diff: null } }, {}]]);
  expect(findings(environment.entries)).toEqual([]);
  await environment.emit("session_shutdown");
});

it("does not let an older root resolution replace the active workspace", async () => {
  const environment = await setup("omp", false, true);
  const newerRoot = await fsPromises.mkdtemp(
    path.join(tmpdir(), "pair-programmer-newer-"),
  );
  directories.push(newerRoot);
  const paused = Promise.withResolvers<null>();
  const previousResolutions = realpathCalls.get(environment.cwd) ?? 0;
  realpathPauses.set(environment.cwd, [paused.promise]);
  const earlier = environment.emit("session_start");
  await vi.waitFor(() => {
    expect(realpathCalls.get(environment.cwd)).toBe(previousResolutions + 1);
  });
  environment.ctx.cwd = newerRoot;
  Object.assign(environment.ctx.sessionManager, {
    getHeader: () => ({ id: "newer-session" }),
  });
  await environment.emit("session_switch", { reason: "new" });
  paused.resolve(null);
  await earlier;
  const file = path.join(newerRoot, "change.ts");
  await fsPromises.writeFile(file, inheritedSource);
  vi.mocked(reviewFile).mockResolvedValue([inheritedProposal]);
  await environment.emit("tool_result", {
    toolName: "write",
    input: { path: file },
    isError: false,
  });
  await advanceReviews(() => {
    expect(
      findings(environment.entries).map((finding) => finding.file),
    ).toEqual(["change.ts"]);
  });
  await environment.emit("turn_end");
  expect(environment.sendMessage).toHaveBeenCalledOnce();
  await environment.emit("session_shutdown");
});

it.each(["resolve", "reject"] as const)(
  "preserves active reviewers when an old configuration load %ss",
  async (outcome) => {
    const environment = await setup("omp");
    const paused = Promise.withResolvers<reviewerModule.ReviewerSetup>();
    const entered = Promise.withResolvers<null>();
    const load = vi
      .spyOn(reviewerModule, "loadReviewers")
      .mockImplementationOnce(() => {
        entered.resolve(null);
        return paused.promise;
      })
      .mockResolvedValueOnce({
        kind: "configured",
        root: environment.cwd,
        reviewers: [
          {
            model: "current",
            prompt: "Current reviewer",
            include: ["**/*.ts"],
            exclude: [],
          },
        ],
      });
    const earlier = environment.emit("session_start");
    await entered.promise;
    Object.assign(environment.ctx.sessionManager, {
      getHeader: () => ({ id: "newer-session" }),
    });
    await environment.emit("session_switch", { reason: "new" });
    if (outcome === "resolve")
      paused.resolve({
        kind: "configured",
        root: environment.cwd,
        reviewers: [],
      });
    else paused.reject(new Error("old configuration invalid"));
    await earlier;
    load.mockRestore();
    const file = path.join(environment.cwd, "change.ts");
    await fsPromises.writeFile(file, inheritedSource);
    vi.mocked(reviewFile).mockResolvedValue([inheritedProposal]);
    await environment.emit("tool_result", {
      toolName: "write",
      input: { path: file },
      isError: false,
    });
    await advanceReviews(() => {
      expect(findings(environment.entries)).toHaveLength(1);
    });
    expect(environment.notify).not.toHaveBeenCalled();
    await environment.emit("session_shutdown");
  },
);

it.each(["resolve", "reject"] as const)(
  "ignores a baseline capture that %ss after a newer session starts",
  async (outcome) => {
    const environment = await setup("omp", false, true);
    const file = path.join(environment.cwd, "change.ts");
    await fsPromises.writeFile(file, inheritedSource);
    const snapshot = await changeEvidence.captureBaseline(environment.cwd);
    const delayed = Promise.withResolvers<changeEvidence.BaselineCapture>();
    const capture = vi
      .spyOn(changeEvidence, "captureBaseline")
      .mockReturnValueOnce(delayed.promise)
      .mockResolvedValueOnce(
        outcome === "resolve"
          ? { status: "unavailable", reason: "timeout" }
          : snapshot,
      );
    let sessionId = "delayed-session";
    Object.assign(environment.ctx.sessionManager, {
      getHeader: () => ({ id: sessionId }),
    });
    const earlier = environment.emit("session_switch", { reason: "new" });
    await vi.waitFor(() => {
      expect(capture).toHaveBeenCalledOnce();
    });
    sessionId = "current-session";
    await environment.emit("session_switch", { reason: "new" });
    if (outcome === "resolve") delayed.resolve(snapshot);
    else delayed.reject(new Error("cancelled acquisition"));
    await earlier;
    capture.mockRestore();
    vi.mocked(reviewFile).mockResolvedValue([inheritedProposal]);
    vi.mocked(isInherited).mockImplementation(({ evidence }) =>
      Promise.resolve(evidence.status === "available"),
    );
    await environment.emit("tool_result", {
      toolName: "edit",
      input: { path: file },
      isError: false,
    });
    await advanceReviews(() => {
      expect(vi.mocked(isInherited).mock.settledResults[0]?.type).toBe(
        "fulfilled",
      );
      expect(findings(environment.entries)).toHaveLength(
        outcome === "resolve" ? 1 : 0,
      );
    });
    await environment.emit("session_shutdown");
  },
);

it("keeps ordinary reviews working after a failed baseline capture", async () => {
  const capture = vi
    .spyOn(changeEvidence, "captureBaseline")
    .mockRejectedValueOnce(new Error("snapshot unreadable"));
  const environment = await setup("pi", false, true);
  capture.mockRestore();
  const file = path.join(environment.cwd, "change.ts");
  await fsPromises.writeFile(file, inheritedSource);
  vi.mocked(reviewFile).mockResolvedValue([inheritedProposal]);
  await environment.emit("tool_result", {
    toolName: "write",
    input: { path: file },
    isError: false,
  });
  await advanceReviews(() => {
    expect(findings(environment.entries)).toHaveLength(1);
  });
  await environment.emit("turn_end");
  expect(environment.sendMessage).toHaveBeenCalledOnce();
  await environment.emit("session_shutdown");
});

it("runs one built-in reviewer for a write without project configuration", async () => {
  const environment = await setup("pi", false, true);
  const file = path.join(environment.cwd, "change.ts");
  await fsPromises.writeFile(file, "export const value = 1;\n");
  vi.mocked(reviewFile).mockResolvedValue([]);
  await environment.emit("tool_result", {
    toolName: "write",
    input: { path: file },
    isError: false,
  });
  await advanceReviews(() => {
    expect(reviewFile).toHaveBeenCalledOnce();
  });
  expect(vi.mocked(reviewFile).mock.calls[0]?.[0].model).toBe("openai/gpt-5");
  await environment.emit("session_shutdown");
});

it.each(["pi", "omp"] as const)(
  "%s gates coding until a direct or routed decision is persisted with a reason",
  async (host) => {
    const environment = await setup(host);
    const file = path.join(environment.cwd, "change.ts");
    await fsPromises.writeFile(
      file,
      "const user = null;\nconsole.log(user.name);\n",
    );
    const { promise, resolve } = Promise.withResolvers<ProposedFinding[]>();
    vi.mocked(reviewFile).mockReturnValueOnce(promise).mockResolvedValue([]);

    expect(
      await environment.emit("tool_result", {
        toolName: "write",
        input: { path: file },
        isError: false,
      }),
    ).toBeUndefined();
    expect(
      await environment.emit("tool_call", {
        toolName: "edit",
        input: { path: file },
      }),
    ).toBeUndefined();
    await advanceReviews(() => {
      expect(reviewFile).toHaveBeenCalledTimes(2);
    });
    resolve([
      {
        line: 2,
        title: "Null dereference",
        quote: "user.name",
        evidence: "A missing user throws",
      },
    ]);
    await advanceReviews(() => {
      expect(findings(environment.entries)).toHaveLength(1);
    });
    await environment.emit("turn_end");
    expect(environment.sendMessage).toHaveBeenCalledOnce();
    const blocked = await environment.emit("tool_call", {
      toolName: "edit",
      input: { path: file },
    });
    if (
      typeof blocked !== "object" ||
      blocked === null ||
      !("reason" in blocked)
    ) {
      throw new Error("Expected a blocked tool");
    }
    expect(blocked).toMatchObject({ block: true });
    expect(blocked.reason).toContain("Null dereference");
    const identifier = findings(environment.entries)[0]?.id;
    if (identifier === undefined || identifier.length === 0)
      throw new Error("Missing recorded finding");
    const params = {
      findingId: identifier,
      decision: "reject" as const,
      reason: "The input is always present",
    };
    const decisionCall =
      host === "pi"
        ? { toolName: "pair_programmer_decide", input: params }
        : {
            toolName: "write",
            input: {
              path: "xd://pair_programmer_decide",
              content: JSON.stringify(params),
            },
          };
    const gatedCalls = [
      { toolName: "read", input: { path: "xd://another_tool" } },
      { toolName: "bash", input: { command: "npm run check" } },
      { toolName: "todo", input: { op: "done", task: "Verify" } },
      { toolName: "edit", input: { path: "xd://pair_programmer_decide" } },
      { toolName: "write", input: {} },
      ...[
        file,
        "xd://another_tool",
        "xd://pair_programmer_decide/",
        "xd://pair_programmer_decide?extra=true",
        "xd://Pair_Programmer_Decide",
        "xd://pair_programmer_decide_extra",
      ].map((target) => ({
        toolName: "write",
        input: { path: target, content: JSON.stringify(params) },
      })),
    ];
    for (const call of gatedCalls) {
      expect(await environment.emit("tool_call", call)).toMatchObject({
        block: true,
      });
    }
    for (const target of [
      "xd://pair_programmer_decide",
      " XD://pair_programmer_decide\n",
    ]) {
      expect(
        await environment.emit("tool_call", {
          toolName: "read",
          input: { path: target },
        }),
      ).toBeUndefined();
    }
    expect(await environment.emit("tool_call", decisionCall)).toBeUndefined();
    expect(
      (await environment.decide("decision", { ...params, reason: " \n " }))
        .details.saved,
    ).toBe(false);
    expect(
      environment.entries.some((entry) => entry.data.action === "decide"),
    ).toBe(false);
    expect(await environment.emit("tool_call", gatedCalls[0])).toMatchObject({
      block: true,
    });

    environment.failEntry(new Error("Session storage unavailable"));
    await expect(async () => {
      await environment.decide("decision", params);
    }).rejects.toThrow("Session storage unavailable");
    expect(await environment.emit("tool_call", gatedCalls[0])).toMatchObject({
      block: true,
    });
    environment.failEntry();

    expect(await environment.emit("tool_call", decisionCall)).toBeUndefined();
    expect((await environment.decide("decision", params)).details.saved).toBe(
      true,
    );
    expect(environment.entries.at(-1)?.data).toEqual({
      action: "decide",
      id: identifier,
      verdict: "reject",
      reason: params.reason,
    });
    expect(
      environment.sendMessage.mock.calls.filter(([message]) => message.display),
    ).toHaveLength(0);
    for (const call of gatedCalls) {
      expect(await environment.emit("tool_call", call)).toBeUndefined();
    }
    await environment.emit("session_start");
    for (const call of gatedCalls) {
      expect(await environment.emit("tool_call", call)).toBeUndefined();
    }
    await environment.emit("session_shutdown");
  },
);

describe.each(["pi", "omp"] as const)(
  "reading before deciding on %s",
  (host) => {
    const reads = [
      { toolName: "read", input: { path: "src/main.ts:10-20" } },
      { toolName: "grep", input: { pattern: "GameId" } },
      { toolName: "find", input: { pattern: "*.ts", path: "src" } },
    ];

    async function withFindings(count: number): Promise<{
      environment: Awaited<ReturnType<typeof setup>>;
      decideAll: () => Promise<void>;
    }> {
      const environment = await setup(host);
      const file = path.join(environment.cwd, "change.ts");
      await fsPromises.writeFile(file, "one();\ntwo();\n");
      vi.mocked(reviewFile)
        .mockResolvedValueOnce(
          ["one()", "two()"].slice(0, count).map((quote, index) => ({
            line: index + 1,
            title: `Unsafe ${quote}`,
            quote,
            evidence: `${quote} can throw`,
          })),
        )
        .mockResolvedValue([]);
      await environment.emit("tool_result", {
        toolName: "write",
        input: { path: file },
        isError: false,
      });
      await advanceReviews(() => {
        expect(findings(environment.entries)).toHaveLength(count);
      });
      return {
        environment,
        decideAll: async () => {
          for (const { id } of findings(environment.entries))
            await environment.decide("decision", {
              findingId: id,
              decision: "reject",
              reason: "Checked the callers",
            });
        },
      };
    }

    it("blocks the first read with the finding, then lets the agent look", async () => {
      const { environment, decideAll } = await withFindings(2);
      expect(await environment.emit("tool_call", reads[0])).toMatchObject({
        block: true,
        reason: expect.stringMatching(
          /Unsafe one\(\)[\s\S]*Unsafe two\(\)[\s\S]*read or search files/,
        ) as unknown,
      });
      for (const call of reads)
        expect(await environment.emit("tool_call", call)).toBeUndefined();
      for (const toolName of ["bash", "edit", "write"])
        expect(
          await environment.emit("tool_call", { toolName, input: {} }),
        ).toMatchObject({ block: true });
      const [first] = findings(environment.entries);
      await environment.decide("decision", {
        findingId: first?.id ?? "",
        decision: "reject",
        reason: "Checked the callers",
      });
      expect(
        await environment.emit("tool_call", { toolName: "bash", input: {} }),
      ).toMatchObject({ block: true });
      await decideAll();
      expect(
        await environment.emit("tool_call", { toolName: "bash", input: {} }),
      ).toBeUndefined();
    });

    it("still blocks a read when a queued finding has not reached the model", async () => {
      const { environment } = await withFindings(1);
      environment.isIdle.mockReturnValue(true);
      await environment.emit("agent_settled");
      expect(environment.sendMessage).toHaveBeenCalledOnce();
      expect(await environment.emit("tool_call", reads[0])).toMatchObject({
        block: true,
        reason: expect.stringContaining("Unsafe one()") as unknown,
      });
    });

    it("allows a read at once when the finding is in the model's context", async () => {
      const { environment } = await withFindings(1);
      await environment.emit("turn_end");
      const [message] = environment.sendMessage.mock.calls[0] ?? [];
      await environment.emit("context", {
        messages: [{ role: "custom", ...message }],
      });
      expect(await environment.emit("tool_call", reads[0])).toBeUndefined();
    });

    it("keeps addresses and replaced tools blocked", async () => {
      const { environment } = await withFindings(1);
      await environment.emit("tool_call", reads[0]);
      for (const target of [
        "xd://another_tool",
        " XD://another_tool",
        "ssh:/host/file",
        "https://example.com",
        "www.example.com",
        "src/main.ts;xd://another_tool",
      ])
        expect(
          await environment.emit("tool_call", {
            toolName: "read",
            input: { path: target },
          }),
        ).toMatchObject({ block: true });
      overriddenTools = ["read"];
      expect(await environment.emit("tool_call", reads[0])).toMatchObject({
        block: true,
      });
    });
  },
);

it("turns activity off and back on without changing reviewer configuration", async () => {
  const environment = await setup();
  const file = path.join(environment.cwd, "change.ts");
  await fsPromises.writeFile(file, "export const value = 1;\n");
  await environment.command("pair-programmer");
  expect(environment.notify).toHaveBeenLastCalledWith(
    "Pair Programmer off.",
    "info",
  );
  await environment.emit("tool_result", {
    toolName: "write",
    input: { path: file },
    isError: false,
  });
  await vi.advanceTimersByTimeAsync(150);
  expect(reviewFile).not.toHaveBeenCalled();
  await environment.command("pair-programmer");
  expect(environment.notify).toHaveBeenLastCalledWith(
    "Pair Programmer on.",
    "info",
  );
  vi.mocked(reviewFile).mockResolvedValue([]);
  await environment.emit("tool_result", {
    toolName: "edit",
    input: { path: file },
    isError: false,
  });
  await advanceReviews(() => {
    expect(reviewFile).toHaveBeenCalled();
  });
  expect(vi.mocked(reviewFile).mock.calls[0]?.[0].model).toBe("openai/gpt-5");
  await environment.emit("session_shutdown");
});

it("ignores reviewer failures without blocking coding or delivering findings", async () => {
  const environment = await setup();
  const file = path.join(environment.cwd, "change.ts");
  await fsPromises.writeFile(file, "export const value = 1;\n");
  vi.mocked(reviewFile).mockRejectedValueOnce(new Error("model unavailable"));
  vi.mocked(reviewFile).mockResolvedValue([]);
  await environment.emit("tool_result", {
    toolName: "write",
    input: { path: file },
    isError: false,
  });
  await advanceReviews(() => {
    expect(reviewFile).toHaveBeenCalledTimes(2);
  });
  expect(
    await environment.emit("tool_call", { toolName: "bash" }),
  ).toBeUndefined();
  expect(environment.sendMessage).not.toHaveBeenCalled();
  await environment.emit("session_shutdown");
});

it("coalesces bursts, skips completed unchanged revisions, and drops stale reviewer results", async () => {
  const environment = await setup();
  const file = path.join(environment.cwd, "change.ts");
  await fsPromises.writeFile(file, "export const value = 1;\n");
  vi.mocked(reviewFile).mockResolvedValue([
    {
      line: 1,
      title: "First value",
      quote: "value = 1",
      evidence: "Original evidence",
    },
  ]);
  await environment.emit("tool_result", {
    toolName: "write",
    input: { path: file },
    isError: false,
  });
  await environment.emit("tool_result", {
    toolName: "edit",
    input: { path: file },
    isError: false,
  });
  await advanceReviews(() => {
    expect(findings(environment.entries)).toHaveLength(2);
  });
  vi.mocked(reviewFile).mockResolvedValue([]);
  await environment.emit("tool_result", {
    toolName: "edit",
    input: { path: file },
    isError: false,
  });
  await vi.advanceTimersByTimeAsync(150);
  await advanceReviews(() => {
    expect(reviewFile).toHaveBeenCalledTimes(2);
  });

  const pending = Promise.withResolvers<ProposedFinding[]>();
  vi.mocked(reviewFile).mockReturnValueOnce(pending.promise);
  await fsPromises.writeFile(file, "export const value = 2;\n");
  await environment.emit("tool_result", {
    toolName: "edit",
    input: { path: file },
    isError: false,
  });
  await environment.emit("turn_end");
  expect(environment.sendMessage).not.toHaveBeenCalled();
  await vi.waitFor(() => {
    expect(vi.getTimerCount()).toBeGreaterThan(0);
  });
  await environment.emit("turn_end");
  expect(environment.sendMessage).not.toHaveBeenCalled();
  await advanceReviews(() => {
    expect(reviewFile).toHaveBeenCalledTimes(4);
  });
  await fsPromises.writeFile(file, "export const value = 3;\n");
  await environment.emit("tool_result", {
    toolName: "edit",
    input: { path: file },
    isError: false,
  });
  pending.resolve([
    {
      line: 1,
      title: "Old value",
      quote: "value = 2",
      evidence: "Stale evidence",
    },
  ]);
  await advanceReviews(() => {
    expect(reviewFile).toHaveBeenCalledTimes(6);
  });
  expect(findings(environment.entries)).toHaveLength(2);
  expect(
    findings(environment.entries).some(
      (finding) => finding.title === "Old value",
    ),
  ).toBe(false);
  expect(environment.sendMessage).not.toHaveBeenCalled();
  await environment.emit("session_shutdown");
});

it("ignores failed writes, other tools, and paths outside the workspace", async () => {
  const environment = await setup();
  const file = path.join(environment.cwd, "change.ts");
  const outside = await fsPromises.mkdtemp(
    path.join(tmpdir(), "pair-programmer-outside-"),
  );
  directories.push(outside);
  await fsPromises.writeFile(file, "export const value = 1;\n");
  await fsPromises.writeFile(
    path.join(outside, "change.ts"),
    "export const value = 1;\n",
  );
  await environment.emit("tool_result", {
    toolName: "write",
    input: { path: file },
    isError: true,
  });
  await environment.emit("tool_result", {
    toolName: "read",
    input: { path: file },
    isError: false,
  });
  await environment.emit("tool_result", {
    toolName: "edit",
    input: { path: 12 },
    isError: false,
  });
  await environment.emit("tool_result", {
    toolName: "write",
    input: {},
    isError: false,
  });
  await environment.emit("tool_result", {
    toolName: "write",
    input: { path: path.join(outside, "change.ts") },
    isError: false,
  });
  await vi.advanceTimersByTimeAsync(150);
  expect(reviewFile).not.toHaveBeenCalled();
  expect(environment.entries).toHaveLength(0);
  await environment.emit("session_shutdown");
});

it("reviews writes from a symlinked working directory under its canonical root", async () => {
  const environment = await setup("pi", true);
  const file = path.join(environment.cwd, "change.ts");
  await fsPromises.writeFile(file, "export const value = 1;\n");
  vi.mocked(reviewFile).mockResolvedValue([]);
  await environment.emit("tool_result", {
    toolName: "write",
    input: { path: file },
    isError: false,
  });
  await advanceReviews(() => {
    expect(reviewFile).toHaveBeenCalledTimes(2);
  });
  expect(
    vi
      .mocked(reviewFile)
      .mock.calls.every(([request]) => request.file === "change.ts"),
  ).toBe(true);
  await environment.emit("session_shutdown");
});

it("rejects symlink escapes and shares one review key across in-workspace aliases", async () => {
  const environment = await setup();
  const outside = await fsPromises.mkdtemp(
    path.join(tmpdir(), "pair-programmer-outside-"),
  );
  directories.push(outside);
  const externalFile = path.join(outside, "escape.ts");
  const externalAlias = path.join(environment.cwd, "escape.ts");
  await fsPromises.writeFile(externalFile, "export const outside = true;\n");
  await fsPromises.symlink(externalFile, externalAlias);
  vi.mocked(reviewFile).mockResolvedValue([
    {
      line: 1,
      title: "Alias finding",
      quote: "inside",
      evidence: "Canonical evidence",
    },
  ]);
  await environment.emit("tool_result", {
    toolName: "write",
    input: { path: externalAlias },
    isError: false,
  });
  await vi.advanceTimersByTimeAsync(150);
  expect(reviewFile).not.toHaveBeenCalled();

  const file = path.join(environment.cwd, "change.ts");
  const alias = path.join(environment.cwd, "alias.ts");
  await fsPromises.writeFile(file, "export const inside = true;\n");
  await fsPromises.symlink(file, alias);
  await environment.emit("tool_result", {
    toolName: "write",
    input: { path: alias },
    isError: false,
  });
  await advanceReviews(() => {
    expect(findings(environment.entries)).toHaveLength(2);
  });
  await environment.emit("tool_result", {
    toolName: "edit",
    input: { path: file },
    isError: false,
  });
  await vi.waitFor(() => {
    expect(vi.getTimerCount()).toBeGreaterThan(0);
  });
  await vi.advanceTimersByTimeAsync(150);
  await vi.waitFor(() => {
    expect(matchingCalls.get("change.ts")).toBe(2);
  });
  expect(reviewFile).toHaveBeenCalledTimes(2);
  expect(
    vi
      .mocked(reviewFile)
      .mock.calls.every(([request]) => request.file === "change.ts"),
  ).toBe(true);
  await environment.emit("session_shutdown");
});

it("discards ready findings if a changed source disappears before review", async () => {
  const environment = await setup();
  const file = path.join(environment.cwd, "change.ts");
  await fsPromises.writeFile(file, "export const value = 1;\n");
  vi.mocked(reviewFile).mockResolvedValue([
    {
      line: 1,
      title: "Old finding",
      quote: "value",
      evidence: "Obsolete issue",
    },
  ]);
  await environment.emit("tool_result", {
    toolName: "write",
    input: { path: file },
    isError: false,
  });
  await advanceReviews(() => {
    expect(findings(environment.entries)).toHaveLength(2);
  });
  await fsPromises.rm(file);
  await environment.emit("tool_result", {
    toolName: "edit",
    input: { path: file },
    isError: false,
  });
  await advanceReviews(() => {
    expect(
      environment.entries.filter((entry) => entry.data.action === "discard"),
    ).toHaveLength(1);
  });
  await environment.emit("turn_end");
  expect(environment.sendMessage).not.toHaveBeenCalled();
  await environment.emit("session_shutdown");
});

it.each(["pi", "omp"] as const)(
  "%s /pair-clear cancels running and scheduled reviews without blocking fresh work",
  async (host) => {
    const environment = await setup(host, false, true);
    const running = path.join(environment.cwd, "running.ts");
    const queued = path.join(environment.cwd, "queued.ts");
    await fsPromises.writeFile(running, "export const value = 1;\n");
    await fsPromises.writeFile(queued, "export const queued = 1;\n");
    const abandoned = Promise.withResolvers<ProposedFinding[]>();
    vi.mocked(reviewFile).mockReturnValue(abandoned.promise);
    await environment.emit("tool_result", {
      toolName: "write",
      input: { path: running },
      isError: false,
    });
    await advanceReviews(() => {
      expect(reviewFile).toHaveBeenCalledOnce();
    });
    await environment.emit("tool_result", {
      toolName: "write",
      input: { path: queued },
      isError: false,
    });
    await vi.waitFor(() => {
      expect(realpathFinished.get(queued)).toBe(1);
    });
    await environment.command("pair-clear");
    expect(vi.mocked(reviewFile).mock.calls[0]?.[0].signal.aborted).toBe(true);
    await vi.advanceTimersByTimeAsync(1000);
    expect(reviewFile).toHaveBeenCalledOnce();
    expect(persistedStats(environment.statsEntries).reviews.cancelled).toBe(1);

    vi.mocked(reviewFile).mockResolvedValue([]);
    await environment.emit("tool_result", {
      toolName: "edit",
      input: { path: running },
      isError: false,
    });
    await advanceReviews(() => {
      expect(reviewFile).toHaveBeenCalledTimes(2);
    });
    abandoned.resolve([
      { line: 1, title: "Old finding", quote: "value", evidence: "Obsolete" },
    ]);
    await vi.waitFor(() => {
      expect(persistedStats(environment.statsEntries).incompleteJobs).toBe(0);
    });
    await vi.advanceTimersByTimeAsync(1000);
    await environment.emit("turn_end");
    expect(findings(environment.entries)).toEqual([]);
    expect(environment.sendMessage).not.toHaveBeenCalled();
    expect(
      await environment.emit("tool_call", { toolName: "write", input: {} }),
    ).toBeUndefined();
    await environment.emit("session_shutdown");
  },
);

it.each(["pi", "omp"] as const)(
  "%s /pair-clear removes queued and outstanding findings across reloads",
  async (host) => {
    const environment = await setup(host, false, true);
    const file = path.join(environment.cwd, "change.ts");
    await fsPromises.writeFile(file, "export const value = 1;\n");
    const proposals = Array.from({ length: 5 }, (_, index) => ({
      line: 1,
      title: `Problem ${String(index)}`,
      quote: "value",
      evidence: `Distinct problem ${String(index)}`,
    }));
    vi.mocked(reviewFile).mockResolvedValue(proposals);
    const write = {
      toolName: "write",
      input: { path: file },
      isError: false,
    };
    await environment.emit("tool_result", write);
    await advanceReviews(() => {
      expect(findings(environment.entries)).toHaveLength(5);
    });
    expect(
      await environment.emit("tool_call", { toolName: "write", input: {} }),
    ).toMatchObject({ block: true });
    const oldMessage = environment.sendMessage.mock.calls[0]?.[0];
    const priorReviews = persistedStats(environment.statsEntries).reviews;
    await environment.command("pair-clear");
    expect(persistedStats(environment.statsEntries).reviews).toEqual(
      priorReviews,
    );
    environment.sendMessage.mockClear();
    environment.isIdle.mockReturnValue(true);
    await vi.advanceTimersByTimeAsync(1000);
    await environment.emit("turn_end");
    expect(environment.sendMessage).not.toHaveBeenCalled();
    expect(
      await environment.emit("tool_call", { toolName: "write", input: {} }),
    ).toBeUndefined();
    expect(
      await environment.emit("context", {
        messages: [{ ...oldMessage, role: "custom" }],
      }),
    ).toEqual({ messages: [] });
    await environment.emit("session_start");
    expect(
      await environment.emit("tool_call", { toolName: "write", input: {} }),
    ).toBeUndefined();
    expect(environment.sendMessage).not.toHaveBeenCalled();
    await environment.emit("tool_result", write);
    await advanceReviews(() => {
      expect(findings(environment.entries)).toHaveLength(10);
    });
    await environment.emit("session_shutdown");
  },
);

it("OMP does not treat an unavailable journal entry as a review reset", async () => {
  const environment = await setup("omp", false, true);
  const journal = environment.ctx.sessionManager.getEntries() as unknown[];
  journal.push({
    type: "custom",
    customType: "pair-programmer",
    data: {
      action: "add",
      finding: {
        id: "waiting",
        reviewer: "logic",
        file: "change.ts",
        revision: "old",
        line: 1,
        title: "Existing issue",
        evidence: "Still requires a decision",
      },
    },
  });
  const append = resettableSession(environment.ctx);
  await environment.emit("session_start");
  const toolCall = { toolName: "write", input: {} };
  expect(await environment.emit("tool_call", toolCall)).toMatchObject({
    block: true,
  });
  append("model_change");
  vi.spyOn(environment.ctx.sessionManager, "getEntry").mockReturnValueOnce(
    undefined,
  );
  await vi.advanceTimersByTimeAsync(100);
  expect(await environment.emit("tool_call", toolCall)).toMatchObject({
    block: true,
  });
  append("reset_boundary");
  await vi.advanceTimersByTimeAsync(100);
  expect(await environment.emit("tool_call", toolCall)).toBeUndefined();
  await environment.emit("session_shutdown");
});

it("OMP /clear cancels idle reviews and their late results without a session event", async () => {
  const environment = await setup("omp", false, true);
  const append = resettableSession(environment.ctx);
  await environment.emit("session_start");
  const file = path.join(environment.cwd, "change.ts");
  await fsPromises.writeFile(file, "export const value = 1;\n");
  const abandoned = Promise.withResolvers<ProposedFinding[]>();
  vi.mocked(reviewFile).mockReturnValue(abandoned.promise);
  const write = { toolName: "write", input: { path: file }, isError: false };
  await environment.emit("tool_result", write);
  await advanceReviews(() => {
    expect(reviewFile).toHaveBeenCalledOnce();
  });
  append("reset_boundary");
  append("model_change");
  await vi.advanceTimersByTimeAsync(100);
  expect(vi.mocked(reviewFile).mock.calls[0]?.[0].signal.aborted).toBe(true);
  expect(persistedStats(environment.statsEntries).reviews.cancelled).toBe(1);
  vi.mocked(reviewFile).mockResolvedValue([]);
  await environment.emit("tool_result", write);
  await advanceReviews(() => {
    expect(reviewFile).toHaveBeenCalledTimes(2);
  });
  abandoned.resolve([
    { line: 1, title: "Old finding", quote: "value", evidence: "Obsolete" },
  ]);
  await vi.waitFor(() => {
    expect(persistedStats(environment.statsEntries).incompleteJobs).toBe(0);
  });
  await environment.emit("agent_end", { willContinue: false });
  expect(findings(environment.entries)).toEqual([]);
  expect(environment.sendMessage).not.toHaveBeenCalled();
  await environment.emit("session_before_switch");
  append("reset_boundary");
  await vi.advanceTimersByTimeAsync(200);
  expect(persistedStats(environment.statsEntries).reviews.cancelled).toBe(1);
  await environment.emit("session_shutdown");
});

it.each(["decision", "delivery", "context"])(
  "OMP /clear removes old findings before %s without waiting for the monitor",
  async (action) => {
    const environment = await setup("omp", false, true);
    const append = resettableSession(environment.ctx);
    await environment.emit("session_start");
    const file = path.join(environment.cwd, "change.ts");
    await fsPromises.writeFile(file, "export const value = 1;\n");
    vi.mocked(reviewFile).mockResolvedValue([
      { line: 1, title: "Old finding", quote: "value", evidence: "Old issue" },
    ]);
    await environment.emit("tool_result", {
      toolName: "write",
      input: { path: file },
      isError: false,
    });
    await advanceReviews(() => {
      expect(findings(environment.entries)).toHaveLength(1);
    });
    const finding = findings(environment.entries)[0];
    if (finding === undefined) throw new Error("Expected finding");
    if (action !== "delivery") await environment.emit("turn_end");
    environment.sendMessage.mockClear();
    append("reset_boundary");
    if (action === "decision") {
      expect(
        await environment.decide("old", {
          findingId: finding.id,
          decision: "accept",
          reason: "Stale",
        }),
      ).toEqual(expect.objectContaining({ details: { saved: false } }));
    } else if (action === "delivery") {
      await environment.emit("agent_end", { willContinue: false });
    } else {
      expect(
        await environment.emit("context", {
          messages: [
            {
              role: "custom",
              customType: "pair-programmer-findings",
              content: finding.id,
            },
          ],
        }),
      ).toEqual({ messages: [] });
    }
    expect(environment.sendMessage).not.toHaveBeenCalled();
    await environment.emit("session_start");
    expect(
      await environment.emit("tool_call", { toolName: "write", input: {} }),
    ).toBeUndefined();
    await environment.emit("turn_end");
    expect(environment.sendMessage).not.toHaveBeenCalled();
    await environment.emit("session_shutdown");
  },
);

it("aborts in-flight work when switched off and suppresses queued finding messages", async () => {
  const environment = await setup();
  const file = path.join(environment.cwd, "change.ts");
  await fsPromises.writeFile(file, "export const broken = true;\n");
  const review = Promise.withResolvers<ProposedFinding[]>();
  vi.mocked(reviewFile).mockReturnValue(review.promise);
  await environment.emit("tool_result", {
    toolName: "write",
    input: { path: file },
    isError: false,
  });
  await advanceReviews(() => {
    expect(reviewFile).toHaveBeenCalledTimes(2);
  });
  await environment.command("pair-programmer");
  expect(
    vi
      .mocked(reviewFile)
      .mock.calls.every(([request]) => request.signal.aborted),
  ).toBe(true);
  review.resolve([
    {
      line: 1,
      title: "Late finding",
      quote: "broken",
      evidence: "No delivery after off",
    },
  ]);
  await environment.emit("turn_end");
  await advanceReviews(() => {
    expect(findings(environment.entries)).toHaveLength(0);
  });
  expect(environment.sendMessage).not.toHaveBeenCalled();
  expect(
    await environment.emit("tool_call", { toolName: "write", input: {} }),
  ).toBeUndefined();
  const suppressed = await environment.emit("context", {
    messages: [
      {
        role: "custom",
        customType: "pair-programmer-findings",
        content: "Review findings:",
        display: true,
      },
      { role: "user", content: "Other conversation" },
    ],
  });
  expect(suppressed).toEqual({
    messages: [{ role: "user", content: "Other conversation" }],
  });
  await environment.command("pair-programmer");
  vi.mocked(reviewFile).mockResolvedValue([]);
  await environment.emit("tool_result", {
    toolName: "write",
    input: { path: file },
    isError: false,
  });
  await advanceReviews(() => {
    expect(reviewFile).toHaveBeenCalledTimes(4);
  });
  await environment.emit("session_shutdown");
});

it("starts fresh reviews after on even when an aborted reviewer never settles", async () => {
  const environment = await setup();
  const file = path.join(environment.cwd, "change.ts");
  await fsPromises.writeFile(file, "export const value = 1;\n");
  const abandoned = Promise.withResolvers<ProposedFinding[]>();
  vi.mocked(reviewFile).mockReturnValue(abandoned.promise);
  await environment.emit("tool_result", {
    toolName: "write",
    input: { path: file },
    isError: false,
  });
  await advanceReviews(() => {
    expect(reviewFile).toHaveBeenCalledTimes(2);
  });
  await environment.command("pair-programmer");
  await environment.command("pair-programmer");
  vi.mocked(reviewFile).mockResolvedValue([]);
  await environment.emit("tool_result", {
    toolName: "edit",
    input: { path: file },
    isError: false,
  });
  await advanceReviews(() => {
    expect(reviewFile).toHaveBeenCalledTimes(4);
  });
  abandoned.resolve([
    { line: 1, title: "Abandoned", quote: "value", evidence: "Stale job" },
  ]);
  await advanceReviews(() => {
    expect(findings(environment.entries)).toHaveLength(0);
  });
  expect(
    await environment.emit("tool_call", { toolName: "write", input: {} }),
  ).toBeUndefined();
  await environment.emit("session_shutdown");
});

it("restores delivered decisions after session start and removes decided findings from model context", async () => {
  const environment = await setup();
  const file = path.join(environment.cwd, "change.ts");
  await fsPromises.writeFile(file, "export const broken = true;\n");
  vi.mocked(reviewFile).mockResolvedValue([
    { line: 1, title: "First", quote: "broken", evidence: "First issue" },
    { line: 1, title: "Second", quote: "true", evidence: "Second issue" },
  ]);
  await environment.emit("tool_result", {
    toolName: "write",
    input: { path: file },
    isError: false,
  });
  await advanceReviews(() => {
    expect(findings(environment.entries)).toHaveLength(4);
  });
  await environment.emit("turn_end");
  const first = findings(environment.entries)[0];
  const second = findings(environment.entries)[1];
  if (!first || !second) throw new Error("Missing findings");
  expect(environment.sendMessage).toHaveBeenCalledWith(
    expect.objectContaining({
      customType: "pair-programmer-findings",
      display: false,
    }),
    expect.anything(),
  );
  expect(
    (
      await environment.decide("decision", {
        findingId: first.id,
        decision: "accept",
        reason: "Confirmed by caller",
      })
    ).details.saved,
  ).toBe(true);
  expect(environment.sendMessage).toHaveBeenCalledWith(
    expect.objectContaining({
      customType: "pair-programmer-accepted",
      display: true,
    }),
    expect.objectContaining({ triggerTurn: false }),
  );
  const published = environment.sendMessage.mock.calls.filter(
    ([message]) => message.display,
  );
  expect(published).toHaveLength(1);
  expect(published[0]?.[0].content).toContain("Confirmed by caller");
  expect(published[0]?.[0].content).toContain("First issue");
  expect(published[0]?.[0].content).toContain("change.ts:1");
  expect(
    (
      await environment.decide("decision", {
        findingId: first.id,
        decision: "accept",
        reason: "Tried twice",
      })
    ).details.saved,
  ).toBe(false);
  expect(
    environment.sendMessage.mock.calls.filter(([message]) => message.display),
  ).toHaveLength(1);
  const context = await environment.emit("context", {
    messages: [
      {
        role: "custom",
        customType: "pair-programmer-findings",
        content: `Review findings:\n- ${first.id}\n- ${second.id}`,
        display: true,
      },
    ],
  });
  expect(JSON.stringify(context)).toContain(second.id);
  expect(JSON.stringify(context)).not.toContain(first.id);
  await environment.emit("session_start");
  expect(
    await environment.emit("tool_call", { toolName: "write", input: {} }),
  ).toMatchObject({ block: true });
  expect(
    (
      await environment.decide("decision", {
        findingId: first.id,
        decision: "reject",
        reason: "Duplicate decision",
      })
    ).details.saved,
  ).toBe(false);
  for (const finding of findings(environment.entries).slice(1)) {
    expect(
      (
        await environment.decide("decision", {
          findingId: finding.id,
          decision: "reject",
          reason: "Investigated and safe",
        })
      ).details.saved,
    ).toBe(true);
  }
  expect(
    await environment.emit("tool_call", { toolName: "write", input: {} }),
  ).toBeUndefined();
  await environment.emit("session_shutdown");
});

it("names decided findings and notifies accepted ones in RPC clients such as T3 Code", async () => {
  const environment = await rpcSetup();
  const file = path.join(environment.cwd, "change.ts");
  await fsPromises.writeFile(file, "export const broken = true;\n");
  vi.mocked(reviewFile).mockResolvedValue([
    { line: 1, title: "Broken flag", quote: "broken", evidence: "Always on" },
  ]);
  await environment.emit("tool_result", {
    toolName: "write",
    input: { path: file },
    isError: false,
  });
  await advanceReviews(() => {
    expect(findings(environment.entries)).toHaveLength(2);
  });
  await environment.emit("turn_end");
  const [first, second] = findings(environment.entries);
  if (!first || !second) throw new Error("Missing findings");
  environment.notify.mockClear();
  const accepted = await environment.decide("decision", {
    findingId: first.id,
    decision: "accept",
    reason: "Confirmed by caller",
  });
  expect(accepted.content[0]?.text).toBe(
    `Recorded accept for ${first.id}: Broken flag (change.ts:1).`,
  );
  expect(environment.notify).toHaveBeenCalledExactlyOnceWith(
    "Pair Programmer accepted: Broken flag (change.ts:1)\nbroken — Always on\nReason: Confirmed by caller",
    "info",
  );
  expect(environment.sendMessage).toHaveBeenCalledWith(
    expect.objectContaining({ customType: "pair-programmer-accepted" }),
    expect.anything(),
  );
  const rejected = await environment.decide("decision", {
    findingId: second.id,
    decision: "reject",
    reason: "Same issue",
  });
  expect(rejected.content[0]?.text).toBe(
    `Recorded reject for ${second.id}: Broken flag (change.ts:1).`,
  );
  const unknown = await environment.decide("decision", {
    findingId: "missing",
    decision: "accept",
    reason: "Nothing to accept",
  });
  expect(unknown.details.saved).toBe(false);
  expect(environment.notify).toHaveBeenCalledOnce();
  await environment.emit("session_shutdown");
});

it("shows RPC clients review progress and undecided findings in the status", async () => {
  const environment = await rpcSetup();
  const lastStatus = (): unknown => environment.setStatus.mock.lastCall?.[1];
  expect(lastStatus()).toBe("Pair Programmer: on");
  const file = path.join(environment.cwd, "change.ts");
  await fsPromises.writeFile(file, "export const broken = true;\n");
  const review = Promise.withResolvers<ProposedFinding[]>();
  vi.mocked(reviewFile).mockReturnValue(review.promise);
  await environment.emit("tool_result", {
    toolName: "write",
    input: { path: file },
    isError: false,
  });
  await advanceReviews(() => {
    expect(lastStatus()).toBe("Pair Programmer: on · reviewing");
  });
  review.resolve([
    { line: 1, title: "Broken flag", quote: "broken", evidence: "Always on" },
  ]);
  await advanceReviews(() => {
    expect(lastStatus()).toBe("Pair Programmer: on · 2 findings to decide");
  });
  const updates = environment.setStatus.mock.calls.length;
  await vi.advanceTimersByTimeAsync(1000);
  expect(environment.setStatus).toHaveBeenCalledTimes(updates);
  await environment.emit("turn_end");
  const [first, second] = findings(environment.entries);
  if (!first || !second) throw new Error("Missing findings");
  await environment.decide("decision", {
    findingId: first.id,
    decision: "reject",
    reason: "Intended",
  });
  await advanceReviews(() => {
    expect(lastStatus()).toBe("Pair Programmer: on · 1 finding to decide");
  });
  await environment.decide("decision", {
    findingId: second.id,
    decision: "reject",
    reason: "Intended",
  });
  await advanceReviews(() => {
    expect(lastStatus()).toBe("Pair Programmer: on");
  });
  await environment.command("pair-programmer");
  expect(lastStatus()).toBe("Pair Programmer: off");
  await environment.emit("session_shutdown");
  expect(lastStatus()).toBeUndefined();
  const final = environment.setStatus.mock.calls.length;
  await vi.advanceTimersByTimeAsync(1000);
  expect(environment.setStatus).toHaveBeenCalledTimes(final);
});

it("reviews every written file at once and sends the next finding batch only after decisions", async () => {
  const environment = await setup();
  await fsPromises.writeFile(
    path.join(environment.cwd, "pair-programmer.reviewers.json"),
    JSON.stringify({
      reviewers: [
        {
          model: "current",
          prompt: "Find correctness defects",
          include: ["**/*.ts"],
          exclude: [],
        },
      ],
    }),
  );
  await environment.emit("session_start");
  const firstFile = path.join(environment.cwd, "first.ts");
  const secondFile = path.join(environment.cwd, "second.ts");
  const thirdFile = path.join(environment.cwd, "third.ts");
  await Promise.all(
    [firstFile, secondFile, thirdFile].map((file) =>
      fsPromises.writeFile(file, "export const value = true;\n"),
    ),
  );
  const first = Promise.withResolvers<ProposedFinding[]>();
  const second = Promise.withResolvers<ProposedFinding[]>();
  vi.mocked(reviewFile)
    .mockReturnValueOnce(first.promise)
    .mockReturnValueOnce(second.promise)
    .mockResolvedValue([]);
  for (const file of [firstFile, secondFile, thirdFile]) {
    await environment.emit("tool_result", {
      toolName: "write",
      input: { path: file },
      isError: false,
    });
  }
  await advanceReviews(() => {
    expect(reviewFile).toHaveBeenCalledTimes(3);
  });
  expect(
    await environment.emit("tool_call", { toolName: "bash" }),
  ).toBeUndefined();
  first.resolve(
    Array.from({ length: 5 }, (_, index) => ({
      line: 1,
      title: `Issue ${String(index)}`,
      quote: "value",
      evidence: `Distinct problem ${String(index)}`,
    })),
  );
  second.resolve([]);
  await advanceReviews(() => {
    expect(findings(environment.entries)).toHaveLength(5);
  });
  await environment.emit("turn_end");
  expect(environment.sendMessage).toHaveBeenCalledTimes(1);
  expect(
    environment.entries.find((entry) => entry.data.action === "deliver")?.data
      .ids,
  ).toHaveLength(4);
  expect(
    await environment.emit("tool_call", { toolName: "write", input: {} }),
  ).toMatchObject({ block: true });
  for (const finding of findings(environment.entries).slice(0, 4)) {
    expect(
      (
        await environment.decide("decision", {
          findingId: finding.id,
          decision: "accept",
          reason: "Confirmed in source",
        })
      ).details.saved,
    ).toBe(true);
  }
  expect(
    await environment.emit("tool_call", { toolName: "write", input: {} }),
  ).toMatchObject({ block: true });
  expect(
    environment.entries.filter((entry) => entry.data.action === "deliver"),
  ).toHaveLength(2);
  const last = findings(environment.entries)[4];
  if (!last) throw new Error("Missing final finding");
  expect(
    (
      await environment.decide("decision", {
        findingId: last.id,
        decision: "reject",
        reason: "Mitigated elsewhere",
      })
    ).details.saved,
  ).toBe(true);
  expect(
    await environment.emit("tool_call", { toolName: "write", input: {} }),
  ).toBeUndefined();
  await environment.emit("session_shutdown");
});

it("warns on invalid configuration without running unconfigured reviewers", async () => {
  const environment = await setup();
  const file = path.join(environment.cwd, "change.ts");
  await fsPromises.writeFile(file, "export const value = 1;\n");
  await fsPromises.writeFile(
    path.join(environment.cwd, "pair-programmer.reviewers.json"),
    "{bad JSON",
  );
  await environment.emit("session_start");
  const warning: unknown = environment.notify.mock.calls[0]?.[0];
  expect(warning).toContain("invalid JSON");
  expect(environment.notify.mock.calls[0]?.[1]).toBe("warning");
  await environment.emit("tool_result", {
    toolName: "write",
    input: { path: file },
    isError: false,
  });
  await vi.advanceTimersByTimeAsync(150);
  expect(reviewFile).not.toHaveBeenCalled();
  await environment.emit("session_shutdown");
});

it("dispatches reviews through the OMP host when Pi streaming is unavailable", async () => {
  const environment = await setup("omp");
  const file = path.join(environment.cwd, "change.ts");
  await fsPromises.writeFile(file, "export const value = 1;\n");
  vi.mocked(reviewFile).mockResolvedValue([]);
  await environment.emit("tool_result", {
    toolName: "write",
    input: { path: file },
    isError: false,
  });
  await advanceReviews(() => {
    expect(reviewFile).toHaveBeenCalledTimes(2);
  });
  expect(
    vi
      .mocked(reviewFile)
      .mock.calls.every(([request]) => request.host === "omp"),
  ).toBe(true);
  await environment.emit("session_shutdown");
});

it("restores the off state across session changes without rereading reviewer settings on toggles", async () => {
  const environment = await setup();
  const file = path.join(environment.cwd, "change.ts");
  await fsPromises.writeFile(file, "export const value = 1;\n");
  await environment.command("pair-programmer");
  await environment.emit("session_start");
  vi.mocked(reviewFile).mockResolvedValue([]);
  await environment.emit("tool_result", {
    toolName: "write",
    input: { path: file },
    isError: false,
  });
  await vi.advanceTimersByTimeAsync(150);
  expect(reviewFile).not.toHaveBeenCalled();
  await environment.command("pair-programmer");
  await environment.emit("tool_result", {
    toolName: "write",
    input: { path: file },
    isError: false,
  });
  await advanceReviews(() => {
    expect(reviewFile).toHaveBeenCalledTimes(2);
  });
  await environment.emit("session_shutdown");
});

it("deduplicates old evidence after edits even if the Jev call fails", async () => {
  const environment = await setup();
  const file = path.join(environment.cwd, "change.ts");
  await fsPromises.writeFile(file, "export const broken = true;\n");
  vi.mocked(reviewFile).mockResolvedValue([
    { line: 1, title: "Bug", quote: "broken", evidence: "Same defect" },
  ]);
  await environment.emit("tool_result", {
    toolName: "write",
    input: { path: file },
    isError: false,
  });
  await advanceReviews(() => {
    expect(findings(environment.entries)).toHaveLength(2);
  });
  await environment.emit("turn_end");
  for (const finding of findings(environment.entries)) {
    expect(
      (
        await environment.decide("decision", {
          findingId: finding.id,
          decision: "reject",
          reason: "Known false positive",
        })
      ).details.saved,
    ).toBe(true);
  }
  systemOne.mockReset();
  systemOne.mockRejectedValue(new Error("Jev unavailable"));
  vi.mocked(reviewFile).mockResolvedValue([
    {
      line: 1,
      title: "Bug",
      quote: "broken",
      evidence: "Reworded same defect",
    },
  ]);
  await fsPromises.writeFile(
    file,
    "export const broken = true;\nexport const next = true;\n",
  );
  await environment.emit("tool_result", {
    toolName: "edit",
    input: { path: file },
    isError: false,
  });
  await advanceReviews(() => {
    expect(reviewFile).toHaveBeenCalledTimes(4);
  });
  await advanceReviews(() => {
    const { calls, settledResults } = systemOne.mock;
    expect(calls).toHaveLength(2);
    expect(settledResults.every(({ type }) => type !== "incomplete")).toBe(
      true,
    );
  });
  await vi.advanceTimersByTimeAsync(150);
  expect(findings(environment.entries)).toHaveLength(2);
  expect(
    await environment.emit("tool_call", { toolName: "write", input: {} }),
  ).toBeUndefined();
  await environment.emit("session_shutdown");
});

it.each(["accept", "reject"] as const)(
  "delivers and independently decides novel evidence after an earlier %s",
  async (decision) => {
    const environment = await setup("pi", false, true);
    const file = path.join(environment.cwd, "change.ts");
    await fsPromises.writeFile(file, inheritedSource);
    vi.mocked(reviewFile).mockResolvedValue([inheritedProposal]);
    await environment.emit("tool_result", {
      toolName: "write",
      input: { path: file },
      isError: false,
    });
    await advanceReviews(() => {
      expect(findings(environment.entries)).toHaveLength(1);
    });
    await environment.emit("turn_end");
    const first = findings(environment.entries)[0];
    if (first === undefined) throw new Error("Missing original finding");
    await environment.decide("original", {
      findingId: first.id,
      decision,
      reason: "Original consequence reviewed",
    });
    await fsPromises.writeFile(
      file,
      `${inheritedSource}displayProfile(null);\n`,
    );
    vi.mocked(reviewFile).mockResolvedValue([
      {
        ...inheritedProposal,
        evidence: "A newly added caller passes null again",
      },
    ]);
    await environment.emit("tool_result", {
      toolName: "edit",
      input: { path: file },
      isError: false,
    });
    await advanceReviews(() => {
      expect(findings(environment.entries)).toHaveLength(2);
    });
    await environment.emit("turn_end");
    const second = findings(environment.entries)[1];
    if (second === undefined) throw new Error("Missing changed finding");
    expect(second.id).not.toBe(first.id);
    expect(
      (
        await environment.decide("changed", {
          findingId: second.id,
          decision: "accept",
          reason: "New caller confirmed",
        })
      ).details.saved,
    ).toBe(true);
    const accepted = environment.sendMessage.mock.calls.filter(
      ([message]) => message.customType === "pair-programmer-accepted",
    );
    expect(accepted.map(([message]) => message.content)).toEqual(
      expect.arrayContaining([expect.stringContaining("New caller confirmed")]),
    );
    expect(accepted).toHaveLength(decision === "accept" ? 2 : 1);
    await environment.emit("session_start");
    expect(
      await environment.emit("tool_call", { toolName: "bash", input: {} }),
    ).toBeUndefined();
    expect(
      (
        await environment.decide("again", {
          findingId: first.id,
          decision: "accept",
          reason: "Already reviewed",
        })
      ).details.saved,
    ).toBe(false);
    await environment.emit("session_shutdown");
  },
);

it("does not dispatch current-model reviewers without a model", async () => {
  const environment = await setup();
  environment.ctx.model = undefined;
  const file = path.join(environment.cwd, "change.ts");
  await fsPromises.writeFile(file, "export const value = 1;\n");
  await environment.emit("tool_result", {
    toolName: "write",
    input: { path: file },
    isError: false,
  });
  await vi.waitFor(() => {
    expect(vi.getTimerCount()).toBeGreaterThan(0);
  });
  await vi.advanceTimersByTimeAsync(150);
  await vi.waitFor(() => {
    expect(matchingCalls.get("change.ts")).toBe(1);
  });
  expect(reviewFile).not.toHaveBeenCalled();
  expect(
    await environment.emit("tool_call", { toolName: "bash" }),
  ).toBeUndefined();
  await environment.emit("session_shutdown");
});

it("runs a configured explicit reviewer without an active host model", async () => {
  const environment = await setup();
  const reviewer = {
    model: "anthropic/claude-sonnet",
    prompt: "Review correctness",
    include: ["**/*.ts"],
    exclude: [],
  };
  await fsPromises.writeFile(
    path.join(environment.cwd, "pair-programmer.reviewers.json"),
    JSON.stringify({ reviewers: [reviewer] }),
  );
  await environment.emit("session_start");
  environment.ctx.model = undefined;
  const file = path.join(environment.cwd, "change.ts");
  await fsPromises.writeFile(file, "export const value = true;\n");
  vi.mocked(reviewFile).mockResolvedValue([]);
  await environment.emit("tool_result", {
    toolName: "write",
    input: { path: file },
    isError: false,
  });
  await advanceReviews(() => {
    expect(reviewFile).toHaveBeenCalledOnce();
  });
  expect(vi.mocked(reviewFile).mock.calls[0]?.[0].model).toBe(
    "anthropic/claude-sonnet",
  );
  await environment.emit("session_shutdown");
});

it("does not expose review messages without active findings and disables decisions while off", async () => {
  const environment = await setup();
  expect(
    await environment.emit("context", {
      messages: [{ role: "user", content: "Continue" }],
    }),
  ).toBeUndefined();
  const file = path.join(environment.cwd, "change.ts");
  await fsPromises.writeFile(file, "export const broken = true;\n");
  vi.mocked(reviewFile).mockResolvedValue([
    { line: 1, title: "Broken", quote: "broken", evidence: "Observed fault" },
  ]);
  await environment.emit("tool_result", {
    toolName: "write",
    input: { path: file },
    isError: false,
  });
  await advanceReviews(() => {
    expect(findings(environment.entries)).toHaveLength(2);
  });
  await environment.emit("before_agent_start");
  expect(environment.sendMessage).toHaveBeenCalledOnce();
  const finding = findings(environment.entries)[0];
  if (finding === undefined) throw new Error("Missing finding");
  await environment.command("pair-programmer");
  expect(
    (
      await environment.decide("decision", {
        findingId: finding.id,
        decision: "accept",
        reason: "Confirmed",
      })
    ).details.saved,
  ).toBe(false);
  expect(
    await environment.emit("context", {
      messages: [
        {
          role: "custom",
          customType: "pair-programmer-findings",
          content: finding.id,
        },
      ],
    }),
  ).toEqual({ messages: [] });
  await environment.emit("session_shutdown");
});

it.each(["revision", "session", "off", "shutdown"] as const)(
  "drops admission after %s changes while Jev is judging",
  async (change) => {
    const environment = await setup("pi", false, true);
    const file = path.join(environment.cwd, "change.ts");
    await fsPromises.writeFile(file, "export const vulnerable = true;\n");
    vi.mocked(reviewFile).mockResolvedValue([
      {
        line: 1,
        title: "Unsafe",
        quote: "vulnerable",
        evidence: "Old evidence",
      },
      {
        line: 1,
        title: "Other issue",
        quote: "true",
        evidence: "More evidence",
      },
    ]);
    const judgment = Promise.withResolvers<unknown>();
    systemOne.mockReturnValueOnce(judgment.promise);
    await environment.emit("tool_result", {
      toolName: "write",
      input: { path: file },
      isError: false,
    });
    await advanceReviews(() => {
      expect(systemOne).toHaveBeenCalledOnce();
    });
    switch (change) {
      case "revision":
        await fsPromises.writeFile(file, "export const vulnerable = false;\n");
        break;
      case "session":
        await environment.emit("session_start");
        break;
      case "off":
        await environment.command("pair-programmer");
        break;
      case "shutdown":
        await environment.emit("session_shutdown");
        break;
    }
    judgment.resolve({ answers: { duplicate: { noul: 0 } } });
    await advanceReviews(() => {
      expect(systemOne.mock.settledResults[0]?.type).toBe("fulfilled");
    });
    expect(findings(environment.entries)).toEqual([]);
    expect(environment.sendMessage).not.toHaveBeenCalled();
    await environment.emit("session_shutdown");
  },
);

it.each(["off", "session", "revision"] as const)(
  "does not persist when %s invalidates the final source freshness read",
  async (change) => {
    const environment = await setup("pi", false, true);
    const file = path.join(environment.cwd, "change.ts");
    await fsPromises.writeFile(file, inheritedSource);
    const review = Promise.withResolvers<ProposedFinding[]>();
    vi.mocked(reviewFile)
      .mockReturnValueOnce(review.promise)
      .mockResolvedValue([]);
    await environment.emit("tool_result", {
      toolName: "write",
      input: { path: file },
      isError: false,
    });
    await advanceReviews(() => {
      expect(reviewFile).toHaveBeenCalledOnce();
    });
    const canonical = await fsPromises.realpath(file);
    const before = sourceReadCalls.get(canonical) ?? 0;
    const reading = Promise.withResolvers<null>();
    sourceReadPauses.set(canonical, [
      Promise.resolve(null),
      Promise.resolve(null),
      reading.promise,
    ]);
    review.resolve([inheritedProposal]);
    await vi.waitFor(() => {
      expect(sourceReadCalls.get(canonical)).toBe(before + 3);
    });
    if (change === "off") await environment.command("pair-programmer");
    else if (change === "session") await environment.emit("session_start");
    else {
      const beforeSchedule = realpathFinished.get(file) ?? 0;
      await environment.emit("tool_result", {
        toolName: "edit",
        input: { path: file },
        isError: false,
      });
      await vi.waitFor(() => {
        expect(realpathFinished.get(file)).toBe(beforeSchedule + 1);
      });
    }
    reading.resolve(null);
    await vi.waitFor(() => {
      expect(sourceReadFinished.get(canonical)).toBe(before + 3);
    });
    await vi.advanceTimersByTimeAsync(150);
    expect(findings(environment.entries)).toEqual([]);
    expect(environment.sendMessage).not.toHaveBeenCalled();
    await environment.emit("session_shutdown");
  },
);

it("stores one file's findings while dropping another file changed during deduplication", async () => {
  const environment = await setup();
  const reviewer = {
    model: "current",
    prompt: "Correctness review",
    include: ["**/*.ts"],
    exclude: [],
  };
  await fsPromises.writeFile(
    path.join(environment.cwd, "pair-programmer.reviewers.json"),
    JSON.stringify({ reviewers: [reviewer] }),
  );
  await environment.emit("session_start");
  const first = path.join(environment.cwd, "first.ts");
  const second = path.join(environment.cwd, "second.ts");
  await fsPromises.writeFile(first, "export const first = true;\n");
  await fsPromises.writeFile(second, "export const second = true;\n");
  vi.mocked(reviewFile).mockImplementation((request) =>
    Promise.resolve([
      { line: 1, title: request.file, quote: "true", evidence: "Source issue" },
      {
        line: 1,
        title: `Additional ${request.file}`,
        quote: "true",
        evidence: "Other issue",
      },
    ]),
  );
  const judgments = [0, 1].map(() => Promise.withResolvers<unknown>());
  for (const judgment of judgments)
    systemOne.mockReturnValueOnce(judgment.promise);
  for (const file of [first, second])
    await environment.emit("tool_result", {
      toolName: "write",
      input: { path: file },
      isError: false,
    });
  await advanceReviews(() => {
    expect(systemOne).toHaveBeenCalledTimes(2);
  });
  await fsPromises.writeFile(second, "export const second = false;\n");
  for (const judgment of judgments)
    judgment.resolve({ answers: { duplicate: { noul: 0 } } });
  await advanceReviews(() => {
    expect(findings(environment.entries)).toHaveLength(2);
  });
  await vi.advanceTimersByTimeAsync(150);
  expect(findings(environment.entries).map((finding) => finding.file)).toEqual([
    "first.ts",
    "first.ts",
  ]);
  await environment.emit("turn_end");
  expect(environment.sendMessage).toHaveBeenCalledOnce();
  await environment.emit("session_shutdown");
});

it("discards a reviewer result when its source disappears before completion", async () => {
  const environment = await setup();
  const file = path.join(environment.cwd, "change.ts");
  await fsPromises.writeFile(file, "export const old = true;\n");
  const oldReview = Promise.withResolvers<ProposedFinding[]>();
  vi.mocked(reviewFile)
    .mockReturnValueOnce(oldReview.promise)
    .mockResolvedValue([]);
  await environment.emit("tool_result", {
    toolName: "write",
    input: { path: file },
    isError: false,
  });
  await advanceReviews(() => {
    expect(reviewFile).toHaveBeenCalledTimes(2);
  });
  const canonicalFile = await fsPromises.realpath(file);
  const previousChecks = realpathFinished.get(canonicalFile) ?? 0;
  await fsPromises.rm(file);
  oldReview.resolve([
    {
      line: 1,
      title: "Deleted finding",
      quote: "old",
      evidence: "No longer present",
    },
  ]);
  await vi.waitFor(() => {
    expect(realpathFinished.get(canonicalFile)).toBeGreaterThan(previousChecks);
  });
  await fsPromises.writeFile(file, "export const next = true;\n");
  vi.mocked(reviewFile).mockResolvedValue([
    {
      line: 1,
      title: "Current finding",
      quote: "next",
      evidence: "New file revision",
    },
  ]);
  await environment.emit("tool_result", {
    toolName: "write",
    input: { path: file },
    isError: false,
  });
  await advanceReviews(() => {
    expect(
      findings(environment.entries).some(
        (finding) => finding.title === "Current finding",
      ),
    ).toBe(true);
  });
  expect(
    findings(environment.entries).some(
      (finding) => finding.title === "Deleted finding",
    ),
  ).toBe(false);
  await environment.emit("session_shutdown");
});

it("aborts a running reviewer when the same file is written again", async () => {
  const environment = await setup();
  const file = path.join(environment.cwd, "change.ts");
  await fsPromises.writeFile(file, "export const value = 1;\n");
  const oldReview = Promise.withResolvers<ProposedFinding[]>();
  vi.mocked(reviewFile)
    .mockReturnValueOnce(oldReview.promise)
    .mockResolvedValue([]);
  await environment.emit("tool_result", {
    toolName: "write",
    input: { path: file },
    isError: false,
  });
  await advanceReviews(() => {
    expect(reviewFile).toHaveBeenCalledTimes(2);
  });
  const originalSignal = vi.mocked(reviewFile).mock.calls[0]?.[0].signal;
  const unrelated = path.join(environment.cwd, "unrelated.ts");
  await fsPromises.writeFile(unrelated, "export const unrelated = true;\n");
  await environment.emit("tool_result", {
    toolName: "write",
    input: { path: unrelated },
    isError: false,
  });
  await advanceReviews(() => {
    expect(reviewFile).toHaveBeenCalledTimes(4);
  });
  expect(originalSignal?.aborted).toBe(false);
  await fsPromises.writeFile(file, "export const value = 2;\n");
  vi.mocked(reviewFile).mockResolvedValue([
    {
      line: 1,
      title: "Current value",
      quote: "value = 2",
      evidence: "Current revision",
    },
  ]);
  await environment.emit("tool_result", {
    toolName: "edit",
    input: { path: file },
    isError: false,
  });
  await vi.waitFor(() => {
    expect(originalSignal?.aborted).toBe(true);
  });
  oldReview.resolve([
    {
      line: 1,
      title: "Old value",
      quote: "value = 1",
      evidence: "Stale revision",
    },
  ]);
  await advanceReviews(() => {
    expect(
      findings(environment.entries).some(
        (finding) => finding.title === "Current value",
      ),
    ).toBe(true);
  });
  expect(
    findings(environment.entries).some(
      (finding) => finding.title === "Old value",
    ),
  ).toBe(false);
  await environment.emit("session_shutdown");
});

it("does not send a directory to reviewers after a write result", async () => {
  const environment = await setup();
  const directory = path.join(environment.cwd, "directory.ts");
  await fsPromises.mkdir(directory);
  vi.mocked(reviewFile).mockResolvedValue([]);
  await environment.emit("tool_result", {
    toolName: "write",
    input: { path: directory },
    isError: false,
  });
  await vi.waitFor(() => {
    expect(vi.getTimerCount()).toBeGreaterThan(0);
  });
  await vi.advanceTimersByTimeAsync(150);
  const file = path.join(environment.cwd, "actual.ts");
  await fsPromises.writeFile(file, "export const actual = true;\n");
  await environment.emit("tool_result", {
    toolName: "write",
    input: { path: file },
    isError: false,
  });
  await advanceReviews(() => {
    expect(reviewFile).toHaveBeenCalledTimes(2);
  });
  expect(
    vi
      .mocked(reviewFile)
      .mock.calls.every(([request]) => request.file === "actual.ts"),
  ).toBe(true);
  await environment.emit("session_shutdown");
});

it("keeps only the newest revision when path resolution finishes out of order", async () => {
  const environment = await setup();
  const file = path.join(environment.cwd, "change.ts");
  await fsPromises.writeFile(file, "export const latest = true;\n");
  const oldResolution = Promise.withResolvers<null>();
  realpathPauses.set(file, [oldResolution.promise]);
  vi.mocked(reviewFile).mockResolvedValue([]);
  await environment.emit("tool_result", {
    toolName: "write",
    input: { path: file },
    isError: false,
  });
  await environment.emit("tool_result", {
    toolName: "edit",
    input: { path: file },
    isError: false,
  });
  await vi.waitFor(() => {
    expect(vi.getTimerCount()).toBeGreaterThan(0);
  });
  oldResolution.resolve(null);
  await advanceReviews(() => {
    expect(reviewFile).toHaveBeenCalledTimes(2);
  });
  expect(
    vi
      .mocked(reviewFile)
      .mock.calls.every(([request]) => request.source.includes("latest")),
  ).toBe(true);
  await environment.emit("session_shutdown");
});

it("ignores workspace root aliases and paths to the canonical parent", async () => {
  const environment = await setup();
  const rootAlias = path.join(environment.cwd, "root-alias");
  const parentAlias = path.join(environment.cwd, "parent-alias");
  await fsPromises.symlink(environment.cwd, rootAlias, "dir");
  await fsPromises.symlink(path.dirname(environment.cwd), parentAlias, "dir");
  await environment.emit("tool_result", {
    toolName: "write",
    input: { path: environment.cwd },
    isError: false,
  });
  await environment.emit("tool_result", {
    toolName: "write",
    input: { path: rootAlias },
    isError: false,
  });
  await environment.emit("tool_result", {
    toolName: "write",
    input: { path: parentAlias },
    isError: false,
  });
  await environment.emit("tool_result", {
    toolName: "write",
    input: { path: path.dirname(environment.cwd) },
    isError: false,
  });
  await vi.advanceTimersByTimeAsync(150);
  expect(reviewFile).not.toHaveBeenCalled();
  expect(
    await environment.emit("tool_call", { toolName: "bash" }),
  ).toBeUndefined();
  await environment.emit("session_shutdown");
});

it("stops a pending debounce immediately when review is turned off", async () => {
  const environment = await setup();
  const file = path.join(environment.cwd, "change.ts");
  await fsPromises.writeFile(file, "export const value = true;\n");
  await environment.emit("tool_result", {
    toolName: "write",
    input: { path: file },
    isError: false,
  });
  await vi.waitFor(() => {
    expect(vi.getTimerCount()).toBeGreaterThan(0);
  });
  await environment.command("pair-programmer");
  await vi.advanceTimersByTimeAsync(150);
  expect(reviewFile).not.toHaveBeenCalled();
  expect(
    await environment.emit("tool_call", { toolName: "edit" }),
  ).toBeUndefined();
  await environment.emit("session_shutdown");
});

it("never takes an absolute path from cross-volume relative resolution for a file", async () => {
  const environment = await setup();
  const file = path.join(environment.cwd, "change.ts");
  await fsPromises.writeFile(file, "export const value = true;\n");
  vi.mocked(reviewFile).mockResolvedValue([]);
  const actualRelative = path.relative.bind(path);
  const relative = vi.spyOn(path, "relative");
  relative.mockImplementationOnce(() => `${path.sep}other-volume.ts`);
  await environment.emit("tool_result", {
    toolName: "write",
    input: { path: file },
    isError: false,
  });
  await advanceReviews(() => {
    expect(reviewFile).toHaveBeenCalledTimes(2);
  });
  expect(
    vi
      .mocked(reviewFile)
      .mock.calls.every(([request]) => request.file === "change.ts"),
  ).toBe(true);
  relative.mockRestore();
  await fsPromises.writeFile(file, "export const value = false;\n");
  const canonicalRelative = vi.spyOn(path, "relative");
  canonicalRelative
    .mockImplementationOnce((from, to) => actualRelative(from, to))
    .mockImplementationOnce(() => `${path.sep}other-volume.ts`);
  await environment.emit("tool_result", {
    toolName: "edit",
    input: { path: file },
    isError: false,
  });
  await vi.waitFor(() => {
    expect(canonicalRelative).toHaveBeenCalledTimes(2);
  });
  canonicalRelative.mockRestore();
  await vi.advanceTimersByTimeAsync(150);
  expect(reviewFile).toHaveBeenCalledTimes(2);
  await environment.emit("session_shutdown");
});

it("stops before dispatch when review is disabled during a source read", async () => {
  const environment = await setup();
  const file = path.join(environment.cwd, "change.ts");
  await fsPromises.writeFile(file, "export const value = true;\n");
  const previousResolutions = realpathFinished.get(file) ?? 0;
  await environment.emit("tool_result", {
    toolName: "write",
    input: { path: file },
    isError: false,
  });
  const reading = await pauseSourceRead(file, previousResolutions);
  await environment.command("pair-programmer");
  reading.resolve(null);
  await vi.waitFor(() => {
    expect(sourceReadFinished.get(reading.canonical)).toBe(1);
  });
  await Promise.resolve();
  expect(reviewFile).not.toHaveBeenCalled();
  expect(
    await environment.emit("tool_call", { toolName: "write", input: {} }),
  ).toBeUndefined();
  await environment.emit("session_shutdown");
});

it("ignores a superseded source read while reviewing the newest revision", async () => {
  const environment = await setup();
  const file = path.join(environment.cwd, "change.ts");
  await fsPromises.writeFile(file, "export const value = 1;\n");
  const previousResolutions = realpathFinished.get(file) ?? 0;
  await environment.emit("tool_result", {
    toolName: "write",
    input: { path: file },
    isError: false,
  });
  const reading = await pauseSourceRead(file, previousResolutions);
  await fsPromises.writeFile(file, "export const value = 2;\n");
  vi.mocked(reviewFile).mockResolvedValue([
    {
      line: 1,
      title: "Current revision",
      quote: "value = 2",
      evidence: "Updated issue",
    },
  ]);
  await environment.emit("tool_result", {
    toolName: "edit",
    input: { path: file },
    isError: false,
  });
  reading.resolve(null);
  await advanceReviews(() => {
    expect(findings(environment.entries)).toHaveLength(2);
  });
  expect(
    findings(environment.entries).every(
      (finding) => finding.title === "Current revision",
    ),
  ).toBe(true);
  expect(reviewFile).toHaveBeenCalledTimes(2);
  await environment.emit("session_shutdown");
});

it("does not discard a replacement directory after review is switched off", async () => {
  const environment = await setup();
  const file = path.join(environment.cwd, "change.ts");
  await fsPromises.writeFile(file, "export const value = true;\n");
  const previousResolutions = realpathFinished.get(file) ?? 0;
  await environment.emit("tool_result", {
    toolName: "write",
    input: { path: file },
    isError: false,
  });
  const read = await pausePreparation(file, previousResolutions);
  await environment.command("pair-programmer");
  await fsPromises.rm(file);
  await fsPromises.mkdir(file);
  read.resolve(null);
  await vi.waitFor(() => {
    expect(statCalls.get(read.canonical)).toBe(1);
  });
  expect(reviewFile).not.toHaveBeenCalled();
  expect(
    environment.entries.some((entry) => entry.data.action === "discard"),
  ).toBe(false);
  await environment.emit("session_shutdown");
});

it("discards findings if a reviewed file vanishes after the debounce fires", async () => {
  const environment = await setup();
  const file = path.join(environment.cwd, "change.ts");
  await fsPromises.writeFile(file, "export const value = true;\n");
  vi.mocked(reviewFile).mockResolvedValue([
    {
      line: 1,
      title: "Original issue",
      quote: "value",
      evidence: "Outdated source",
    },
  ]);
  await environment.emit("tool_result", {
    toolName: "write",
    input: { path: file },
    isError: false,
  });
  await advanceReviews(() => {
    expect(findings(environment.entries)).toHaveLength(2);
  });
  const previousResolutions = realpathFinished.get(file) ?? 0;
  await environment.emit("tool_result", {
    toolName: "edit",
    input: { path: file },
    isError: false,
  });
  const read = await pausePreparation(file, previousResolutions);
  await fsPromises.rm(file);
  read.resolve(null);
  await vi.waitFor(() => {
    expect(realpathCompletions.get(read.canonical)).toBe(1);
  });
  await vi.waitFor(() => {
    expect(
      environment.entries.some((entry) => entry.data.action === "discard"),
    ).toBe(true);
  });
  await environment.emit("turn_end");
  expect(environment.sendMessage).not.toHaveBeenCalled();
  await environment.emit("session_shutdown");
});

it("ignores a read failure from a session stopped during preparation", async () => {
  const environment = await setup();
  const file = path.join(environment.cwd, "change.ts");
  await fsPromises.writeFile(file, "export const value = true;\n");
  const previousResolutions = realpathFinished.get(file) ?? 0;
  await environment.emit("tool_result", {
    toolName: "write",
    input: { path: file },
    isError: false,
  });
  const read = await pausePreparation(file, previousResolutions);
  await environment.command("pair-programmer");
  await fsPromises.rm(file);
  read.resolve(null);
  await vi.waitFor(() => {
    expect(realpathCompletions.get(read.canonical)).toBe(1);
  });
  await Promise.resolve();
  expect(
    environment.entries.some((entry) => entry.data.action === "discard"),
  ).toBe(false);
  expect(reviewFile).not.toHaveBeenCalled();
  await environment.emit("session_shutdown");
});

it("does not persist a failed read into a newly restored session", async () => {
  const environment = await setup();
  const file = path.join(environment.cwd, "change.ts");
  await fsPromises.writeFile(file, "export const value = true;\n");
  const previousResolutions = realpathFinished.get(file) ?? 0;
  await environment.emit("tool_result", {
    toolName: "write",
    input: { path: file },
    isError: false,
  });
  const read = await pausePreparation(file, previousResolutions);
  await environment.emit("session_start");
  await fsPromises.rm(file);
  read.resolve(null);
  await vi.waitFor(() => {
    expect(realpathCompletions.get(read.canonical)).toBe(1);
  });
  await Promise.resolve();
  expect(
    environment.entries.some((entry) => entry.data.action === "discard"),
  ).toBe(false);
  expect(
    await environment.emit("tool_call", { toolName: "bash" }),
  ).toBeUndefined();
  await environment.emit("session_shutdown");
});

it("does not discard a replaced revision after a superseding write", async () => {
  const environment = await setup();
  const file = path.join(environment.cwd, "change.ts");
  await fsPromises.writeFile(file, "export const value = true;\n");
  const previousResolutions = realpathFinished.get(file) ?? 0;
  await environment.emit("tool_result", {
    toolName: "write",
    input: { path: file },
    isError: false,
  });
  const read = await pausePreparation(file, previousResolutions);
  await environment.emit("tool_result", {
    toolName: "edit",
    input: { path: file },
    isError: false,
  });
  await vi.waitFor(() => {
    expect(vi.getTimerCount()).toBeGreaterThan(0);
  });
  await fsPromises.rm(file);
  read.resolve(null);
  await vi.waitFor(() => {
    expect(realpathCompletions.get(read.canonical)).toBe(1);
  });
  await Promise.resolve();
  expect(
    environment.entries.some((entry) => entry.data.action === "discard"),
  ).toBe(false);
  await environment.emit("session_shutdown");
});

it("ignores failed path resolution after the extension is switched off", async () => {
  const environment = await setup();
  const missing = path.join(environment.cwd, "missing.ts");
  const lookup = Promise.withResolvers<null>();
  realpathPauses.set(missing, [lookup.promise]);
  await environment.emit("tool_result", {
    toolName: "write",
    input: { path: missing },
    isError: false,
  });
  await vi.waitFor(() => {
    expect(realpathPauses.get(missing)).toHaveLength(0);
  });
  await environment.command("pair-programmer");
  lookup.resolve(null);
  await vi.waitFor(() => {
    expect(realpathCompletions.get(missing)).toBe(1);
  });
  expect(
    environment.entries.some((entry) => entry.data.action === "discard"),
  ).toBe(false);
  expect(
    await environment.emit("tool_call", { toolName: "bash" }),
  ).toBeUndefined();
  await environment.emit("session_shutdown");
});

it("contains failed background persistence and resumes after storage recovers", async () => {
  const environment = await setup();
  const file = path.join(environment.cwd, "change.ts");
  await fsPromises.writeFile(file, "export const obsolete = true;\n");
  vi.mocked(reviewFile).mockResolvedValue([
    {
      line: 1,
      title: "Obsolete",
      quote: "obsolete",
      evidence: "Historical issue",
    },
  ]);
  await environment.emit("tool_result", {
    toolName: "write",
    input: { path: file },
    isError: false,
  });
  await advanceReviews(() => {
    expect(findings(environment.entries)).toHaveLength(2);
  });
  const attempts = environment.entryAttempts();
  environment.failEntry(new Error("Session storage temporarily unavailable"));
  await fsPromises.rm(file);
  await environment.emit("tool_result", {
    toolName: "edit",
    input: { path: file },
    isError: false,
  });
  await advanceReviews(() => {
    expect(environment.entryAttempts()).toBe(attempts + 1);
  });
  environment.failEntry();
  await environment.emit("tool_result", {
    toolName: "edit",
    input: { path: file },
    isError: false,
  });
  await advanceReviews(() => {
    expect(
      environment.entries.some((entry) => entry.data.action === "discard"),
    ).toBe(true);
  });
  expect(
    await environment.emit("tool_call", { toolName: "read", input: {} }),
  ).toBeUndefined();
  await environment.emit("session_shutdown");
});

it("supersedes only the rewritten file's in-flight reviewers", async () => {
  const environment = await setup();
  const [first, second] = ["first.ts", "second.ts"].map((name) =>
    path.join(environment.cwd, name),
  );
  if (first === undefined || second === undefined)
    throw new Error("Missing files");
  for (const file of [first, second])
    await fsPromises.writeFile(file, "export const value = 1;\n");
  const stalled = Promise.withResolvers<ProposedFinding[]>();
  vi.mocked(reviewFile).mockReturnValue(stalled.promise);
  for (const file of [first, second])
    await environment.emit("tool_result", {
      toolName: "write",
      input: { path: file },
      isError: false,
    });
  await advanceReviews(() => {
    expect(reviewFile).toHaveBeenCalledTimes(4);
  });
  const signals = (name: string): boolean[] =>
    vi
      .mocked(reviewFile)
      .mock.calls.filter(([request]) => request.file === name)
      .map(([request]) => request.signal.aborted);
  await fsPromises.writeFile(first, "export const value = 2;\n");
  vi.mocked(reviewFile).mockResolvedValue([
    { line: 1, title: "Current", quote: "value = 2", evidence: "Fresh" },
  ]);
  await environment.emit("tool_result", {
    toolName: "edit",
    input: { path: first },
    isError: false,
  });
  await advanceReviews(() => {
    expect(reviewFile).toHaveBeenCalledTimes(6);
  });
  expect(signals("first.ts")).toEqual([true, true, false, false]);
  expect(signals("second.ts")).toEqual([false, false]);
  stalled.resolve([
    { line: 1, title: "Stale", quote: "value = 1", evidence: "Old" },
  ]);
  await advanceReviews(() => {
    expect(
      findings(environment.entries).map((finding) => [
        finding.file,
        finding.title,
      ]),
    ).toEqual([
      ["first.ts", "Current"],
      ["first.ts", "Current"],
      ["second.ts", "Stale"],
      ["second.ts", "Stale"],
    ]);
  });
  await environment.emit("session_shutdown");
});

it("reviews identical reviewer configurations once per revision", async () => {
  const environment = await setup();
  const reviewer = {
    model: "current",
    prompt: "Correctness review",
    include: ["**/*.ts"],
    exclude: [],
  };
  await fsPromises.writeFile(
    path.join(environment.cwd, "pair-programmer.reviewers.json"),
    JSON.stringify({ reviewers: [reviewer, reviewer, reviewer] }),
  );
  await environment.emit("session_start");
  const file = path.join(environment.cwd, "change.ts");
  await fsPromises.writeFile(file, "export const value = 1;\n");
  vi.mocked(reviewFile).mockResolvedValue([
    {
      line: 1,
      title: "Duplicate configuration",
      quote: "value",
      evidence: "One material issue",
    },
  ]);
  await environment.emit("tool_result", {
    toolName: "write",
    input: { path: file },
    isError: false,
  });
  await advanceReviews(() => {
    expect(findings(environment.entries)).toHaveLength(1);
  });
  expect(reviewFile).toHaveBeenCalledOnce();
  await environment.emit("turn_end");
  expect(environment.sendMessage).toHaveBeenCalledOnce();
  await environment.emit("session_shutdown");
});

it("passes each reviewer's configured tools to its review", async () => {
  const environment = await setup("pi", false, false, async (cwd) => {
    await fsPromises.writeFile(
      path.join(cwd, "pair-programmer.reviewers.json"),
      JSON.stringify({
        reviewers: [
          {
            model: "current",
            prompt: "Check current library APIs",
            include: ["**/*"],
            exclude: [],
            tools: ["web_search"],
          },
          {
            model: "current",
            prompt: "Review behavior",
            include: ["**/*"],
            exclude: [],
          },
        ],
      }),
    );
  });
  vi.mocked(reviewFile).mockResolvedValue([]);
  await fsPromises.writeFile(path.join(environment.cwd, "change.ts"), "x\n");
  await environment.emit("tool_result", {
    toolName: "write",
    input: { path: "change.ts" },
    isError: false,
  });
  await advanceReviews(() => {
    expect(reviewFile).toHaveBeenCalledTimes(2);
  });
  const calls = vi
    .mocked(reviewFile)
    .mock.calls.map(([request]) => [request.prompt, request.tools]);
  expect(calls).toEqual(
    expect.arrayContaining([
      ["Check current library APIs", ["web_search"]],
      ["Review behavior", []],
    ]),
  );
});

it("stays inert inside a reviewer subprocess", () => {
  vi.stubEnv("PI_PAIR_PROGRAMMER_REVIEWER", "1");
  try {
    const on = vi.fn();
    const registerTool = vi.fn();
    const registerCommand = vi.fn();
    pairProgrammer({
      on,
      registerTool,
      registerCommand,
    } as unknown as ExtensionAPI);
    expect(on).not.toHaveBeenCalled();
    expect(registerTool).not.toHaveBeenCalled();
    expect(registerCommand).not.toHaveBeenCalled();
  } finally {
    vi.unstubAllEnvs();
  }
});

const childRegistryKey = Symbol.for(
  "pi-subagents.required-child-extensions.v1",
);

afterEach(() => {
  Reflect.deleteProperty(globalThis, childRegistryKey);
  Reflect.deleteProperty(
    globalThis,
    Symbol.for("pi-pair-programmer.reviewed-revisions.v1"),
  );
});

function requiredChildren(sessionId: string): unknown {
  const registry = Reflect.get(globalThis, childRegistryKey) as
    { bySession: Map<string, unknown> } | undefined;
  return registry?.bySession.get(sessionId);
}

function withSessionId(
  sessionId: () => string,
): (cwd: string, ctx: ExtensionContext) => Promise<void> {
  return (_cwd, ctx) => {
    Object.assign(ctx.sessionManager, { getSessionId: sessionId });
    return Promise.resolve();
  };
}

function headless(_cwd: string, ctx: ExtensionContext): Promise<void> {
  Object.assign(ctx, { hasUI: false });
  return Promise.resolve();
}

async function headlessRepository(
  cwd: string,
  ctx: ExtensionContext,
): Promise<void> {
  await headless(cwd, ctx);
  await commitRepository(cwd);
}

async function commitRepository(cwd: string): Promise<void> {
  const git = async (...args: string[]): Promise<void> => {
    await promisify(execFile)("git", args, { cwd });
  };
  await git("init", "--quiet");
  await git("add", ".");
  await git(
    "-c",
    "user.name=Test",
    "-c",
    "user.email=test@example.invalid",
    "-c",
    "commit.gpgsign=false",
    "commit",
    "--quiet",
    "--allow-empty",
    "-m",
    "Baseline",
  );
}

function beginSettle(
  environment: { emit: (name: string, event?: unknown) => Promise<unknown> },
  entries: unknown[] = [],
): { result: () => { value: unknown } | undefined; finished: Promise<void> } {
  let outcome: { value: unknown } | undefined;
  const finished = (async () => {
    outcome = {
      value: await environment.emit("agent_before_settle", { entries }),
    };
  })();
  return { result: () => outcome, finished };
}

async function settled(environment: {
  emit: (name: string, event?: unknown) => Promise<unknown>;
}): Promise<unknown> {
  const settling = beginSettle(environment);
  await advanceReviews(() => {
    expect(settling.result()).toBeDefined();
  });
  return settling.result()?.value;
}

function loggedWith(event: string, reasonCode: string): unknown[] {
  return lifecycleLog.mock.calls.flatMap((call: unknown[]) =>
    call[0] === event &&
    typeof call[1] === "object" &&
    call[1] !== null &&
    "reasonCode" in call[1] &&
    call[1].reasonCode === reasonCode
      ? [call[1]]
      : [],
  );
}

const extensionEntry = fileURLToPath(
  new URL("../src/index.ts", import.meta.url),
);

it("finds the config above a subfolder working directory and matches globs from its folder", async () => {
  const environment = await setup("pi", false, true, async (cwd, ctx) => {
    await fsPromises.mkdir(path.join(cwd, ".git"));
    await fsPromises.mkdir(path.join(cwd, "app", "src"), { recursive: true });
    await fsPromises.writeFile(
      path.join(cwd, "pair-programmer.reviewers.json"),
      JSON.stringify({
        reviewers: [
          {
            model: "current",
            prompt: "Review the app",
            include: ["app/src/**/*.ts"],
            exclude: [],
          },
        ],
      }),
    );
    Object.assign(ctx, { cwd: path.join(cwd, "app") });
  });
  await fsPromises.writeFile(
    path.join(environment.cwd, "app", "src", "feature.ts"),
    "export const feature = true;\n",
  );
  await fsPromises.writeFile(
    path.join(environment.cwd, "notes.ts"),
    "export const notes = true;\n",
  );
  vi.mocked(reviewFile).mockResolvedValue([]);
  await environment.emit("tool_result", {
    toolName: "write",
    input: { path: "src/feature.ts" },
    isError: false,
  });
  await environment.emit("tool_result", {
    toolName: "write",
    input: { path: "../notes.ts" },
    isError: false,
  });
  await advanceReviews(() => {
    expect(reviewFile).toHaveBeenCalledOnce();
    expect(loggedWith("review.skipped", "no_matching_reviewer")).toHaveLength(
      1,
    );
  });
  expect(vi.mocked(reviewFile).mock.calls[0]?.[0].file).toBe(
    "app/src/feature.ts",
  );
  expect(environment.notify).not.toHaveBeenCalled();
  expect(loggedWith("session.configured", "configured")).toEqual([
    expect.objectContaining({ count: 1 }),
  ]);
  await environment.emit("session_shutdown");
});

const otherReviewers = JSON.stringify({
  reviewers: [
    {
      model: "current",
      prompt: "Review the other checkout",
      include: ["app/src/**/*.ts"],
      exclude: [],
    },
  ],
});

async function otherCheckout(config: string): Promise<string> {
  const directory = await fsPromises.mkdtemp(
    path.join(tmpdir(), "pair-programmer-other-"),
  );
  directories.push(directory);
  await fsPromises.mkdir(path.join(directory, "app", "src"), {
    recursive: true,
  });
  await fsPromises.writeFile(
    path.join(directory, "pair-programmer.reviewers.json"),
    config,
  );
  await fsPromises.writeFile(
    path.join(directory, "app", "src", "feature.ts"),
    "export const feature = 1;\n",
  );
  await commitRepository(directory);
  return directory;
}

async function sessionPath(cwd: string, file: string): Promise<string> {
  return path
    .relative(
      await fsPromises.realpath(cwd),
      path.join(
        await fsPromises.realpath(path.dirname(file)),
        path.basename(file),
      ),
    )
    .split(path.sep)
    .join("/");
}

async function editOutside(
  environment: { emit: (name: string, event?: unknown) => Promise<unknown> },
  file: string,
  source: string,
): Promise<void> {
  await environment.emit("tool_call", {
    toolName: "edit",
    input: { path: file },
  });
  await fsPromises.mkdir(path.dirname(file), { recursive: true });
  await fsPromises.writeFile(file, source);
  await environment.emit("tool_result", {
    toolName: "edit",
    input: { path: file },
    isError: false,
  });
}

async function sharedWorkspace(...others: string[]): ReturnType<typeof setup> {
  return setup("pi", false, false, async (cwd, ctx) => {
    const src = path.join(cwd, "src");
    await fsPromises.mkdir(src);
    await fsPromises.mkdir(path.join(cwd, ".git"));
    Object.assign(ctx, { cwd: src });
    await fsPromises.writeFile(
      path.join(cwd, reviewerModule.CONFIG_FILE),
      JSON.stringify({
        additionalRoots: [
          ...(await Promise.all(
            others.map((other) => sessionPath(cwd, other)),
          )),
          "../missing-checkout",
        ],
        reviewers: [
          {
            model: "current",
            prompt: "Check the workspace app",
            include: ["app/src/**/*.ts"],
            exclude: ["**/*.test.ts"],
          },
        ],
      }),
    );
  });
}

it("applies one reviewer list independently in the session and each additional root", async () => {
  const others = await Promise.all([
    otherCheckout(otherReviewers),
    otherCheckout(otherReviewers),
  ]);
  await Promise.all(
    others.map((folder) =>
      fsPromises.rm(path.join(folder, reviewerModule.CONFIG_FILE)),
    ),
  );
  const environment = await sharedWorkspace(...others);
  const files = [environment.cwd, ...others].map((folder) =>
    path.join(folder, "app", "src", "feature.ts"),
  );
  vi.mocked(reviewFile).mockResolvedValue([]);
  await Promise.all(
    files.map((file) =>
      editOutside(environment, file, "export const feature = 2;\n"),
    ),
  );
  const expected = await Promise.all(
    files.map((file) => sessionPath(environment.cwd, file)),
  );
  await advanceReviews(() => {
    const reviews = vi.mocked(reviewFile).mock.calls.map(([request]) => ({
      file: request.file,
      prompt: request.prompt,
    }));
    expect(reviews).toHaveLength(3);
    expect(reviews).toEqual(
      expect.arrayContaining(
        expected.map((file) => ({ file, prompt: "Check the workspace app" })),
      ),
    );
  });
  expect(environment.notify).not.toHaveBeenCalled();
  await environment.emit("session_shutdown");
});

it("runs only reviewers with file tools at the root of the reviewed file's repository", async () => {
  const reviewers = [["read", "grep"], undefined].map((tools) => ({
    model: "current",
    prompt: tools === undefined ? "Without tools" : "With file tools",
    include: ["**/*.ts"],
    exclude: [],
    tools,
  }));
  const local = JSON.stringify({ reviewers });
  const shared = await otherCheckout(local);
  await fsPromises.rm(path.join(shared, reviewerModule.CONFIG_FILE));
  const nested = await otherCheckout(local);
  await fsPromises.rename(
    path.join(nested, reviewerModule.CONFIG_FILE),
    path.join(nested, "app", reviewerModule.CONFIG_FILE),
  );
  const plain = await otherCheckout(local);
  await fsPromises.rm(path.join(plain, ".git"), { recursive: true });
  await fsPromises.rename(
    path.join(plain, reviewerModule.CONFIG_FILE),
    path.join(plain, "app", "src", reviewerModule.CONFIG_FILE),
  );
  const environment = await setup("pi", false, false, async (cwd, ctx) => {
    await fsPromises.mkdir(path.join(cwd, "app", "src"), { recursive: true });
    Object.assign(ctx, { cwd: path.join(cwd, "app") });
    await fsPromises.writeFile(
      path.join(cwd, reviewerModule.CONFIG_FILE),
      JSON.stringify({
        additionalRoots: [await sessionPath(cwd, shared)],
        reviewers,
      }),
    );
    await fsPromises.mkdir(path.join(cwd, ".git"));
  });
  const session = environment.cwd;
  const sessionFolder = path.join(session, "app");
  vi.mocked(reviewFile).mockResolvedValue([]);
  let revision = 0;
  const review = async (
    folder: string,
  ): Promise<{ displayed: string; requests: unknown }> => {
    vi.mocked(reviewFile).mockClear();
    const file = path.join(folder, "app", "src", "feature.ts");
    revision += 1;
    await editOutside(
      environment,
      file,
      `export const id = ${String(revision)};\n`,
    );
    await advanceReviews(() => {
      expect(reviewFile).toHaveBeenCalledTimes(2);
    });
    return {
      displayed: await sessionPath(session, file),
      requests: Object.fromEntries(
        vi
          .mocked(reviewFile)
          .mock.calls.map(([{ prompt, cwd, file: shown }]) => [
            prompt,
            { cwd, file: shown },
          ]),
      ),
    };
  };
  for (const [folder, root, file] of [
    [session, session, "app/src/feature.ts"],
    [shared, shared, "app/src/feature.ts"],
    [nested, nested, "app/src/feature.ts"],
    [plain, path.join(plain, "app", "src"), "feature.ts"],
  ] as const) {
    const { displayed, requests } = await review(folder);
    expect(requests).toEqual({
      "With file tools": { cwd: await fsPromises.realpath(root), file },
      "Without tools": { cwd: sessionFolder, file: displayed },
    });
  }
  await fsPromises.rm(path.join(session, ".git"), { recursive: true });
  const { requests } = await review(session);
  expect(requests).toMatchObject({
    "With file tools": {
      cwd: await fsPromises.realpath(session),
      file: "app/src/feature.ts",
    },
  });
  await environment.emit("session_shutdown");
});

it("uses shared globs and the other repository's baseline until a local config takes precedence", async () => {
  const other = await otherCheckout(otherReviewers);
  const config = path.join(other, reviewerModule.CONFIG_FILE);
  await fsPromises.rm(config);
  const environment = await sharedWorkspace(other);
  const file = path.join(other, "app", "src", "feature.ts");
  vi.mocked(reviewFile).mockResolvedValue([]);
  await editOutside(
    environment,
    file,
    "export const feature = 1;\nexport const second = 2;\n",
  );
  await editOutside(
    environment,
    path.join(other, "app", "src", "a.test.ts"),
    "test();\n",
  );
  await advanceReviews(() => {
    expect(reviewFile).toHaveBeenCalledOnce();
    expect(loggedWith("review.skipped", "no_matching_reviewer")).toHaveLength(
      1,
    );
  });
  expect(vi.mocked(reviewFile).mock.calls[0]?.[0]).toMatchObject({
    file: await sessionPath(environment.cwd, file),
    prompt: "Check the workspace app",
    changes: {
      status: "available",
      hunks: [{ start: 2, added: 1, removed: [] }],
    },
  });
  await fsPromises.writeFile(config, otherReviewers);
  await editOutside(environment, file, "export const feature = 2;\n");
  await advanceReviews(() => {
    expect(reviewFile).toHaveBeenCalledTimes(2);
  });
  expect(vi.mocked(reviewFile).mock.calls[1]?.[0].prompt).toBe(
    "Review the other checkout",
  );
  expect(environment.notify).not.toHaveBeenCalled();
  await environment.emit("session_shutdown");
});

it("does not send a queued edit to shared reviewers after a local config appears", async () => {
  const other = await otherCheckout(otherReviewers);
  const config = path.join(other, reviewerModule.CONFIG_FILE);
  await fsPromises.rm(config);
  const environment = await sharedWorkspace(other);
  const file = path.join(other, "app", "src", "feature.ts");
  await editOutside(environment, file, "export const feature = 2;\n");
  await fsPromises.writeFile(config, "{");
  await advanceReviews(() => {
    expect(environment.notify).toHaveBeenCalledExactlyOnceWith(
      expect.stringContaining("invalid JSON"),
      "warning",
    );
  });
  expect(reviewFile).not.toHaveBeenCalled();
  await environment.emit("session_shutdown");
});

it("discards an external lookup that finishes after session shutdown", async () => {
  const other = await otherCheckout(otherReviewers);
  const config = path.join(
    await fsPromises.realpath(other),
    reviewerModule.CONFIG_FILE,
  );
  const file = path.join(other, "app", "src", "feature.ts");
  const environment = await setup();
  const paused = Promise.withResolvers<null>();
  sourceReadPauses.set(config, [paused.promise]);
  await environment.emit("tool_result", {
    toolName: "edit",
    input: { path: file },
    isError: false,
  });
  await advanceReviews(() => {
    expect(sourceReadCalls.get(config)).toBe(1);
  });
  await environment.emit("session_shutdown");
  paused.resolve(null);
  await vi.waitFor(() => {
    expect(sourceReadFinished.get(config)).toBe(1);
  });
  expect(reviewFile).not.toHaveBeenCalled();
  expect(environment.notify).not.toHaveBeenCalled();
});

it("reports workspace, file, and local override coverage without starting reviews", async () => {
  const other = await otherCheckout(otherReviewers);
  const config = path.join(other, reviewerModule.CONFIG_FILE);
  await fsPromises.rm(config);
  const environment = await sharedWorkspace(other);
  Object.assign(environment.ctx, { mode: "rpc" });
  const label = await sessionPath(environment.cwd, other);
  const file = path.join(other, "app", "src", "feature.ts");
  const report = async (args = ""): Promise<string> => {
    environment.notify.mockClear();
    await environment.command("pair-coverage", args);
    expect(environment.notify).toHaveBeenCalledOnce();
    return z.string().parse(environment.notify.mock.calls[0]?.[0]);
  };
  const overview = await report();
  expect(overview).toContain(". (local): 1 reviewer");
  expect(overview).toContain(
    `${label} (shared): 1 reviewer from the session configuration`,
  );
  expect(overview.match(/#1 current: Check the workspace app/gu)).toHaveLength(
    1,
  );
  expect(overview).toContain("app/src/**/*.ts except **/*.test.ts");
  expect(overview).toContain("../missing-checkout: not a canonical Git root");
  expect(await report(file)).toContain("Check the workspace app");
  const excluded = path.join(other, "app", "src", "a.test.ts");
  await fsPromises.writeFile(excluded, "");
  expect(await report(excluded)).toContain(`${label} (shared): 0 reviewers`);
  await fsPromises.writeFile(config, otherReviewers);
  expect(await report()).toContain(`${label} (local): 1 reviewer`);
  expect(await report(file)).toContain("#1 current: Review the other checkout");
  await fsPromises.writeFile(config, "{");
  expect(await report()).toContain("invalid JSON");
  expect(await report(file)).not.toContain("Check the workspace app");
  expect(await report("../pair-programmer.reviewers.json")).toContain(
    ". (local): 0 reviewer",
  );
  expect(await report(".")).toContain("Not a regular file");
  const link = path.join(environment.ctx.cwd, "link.ts");
  await fsPromises.symlink(file, link);
  expect(await report("link.ts")).toContain("Not a regular file");
  expect(await report("missing.ts")).toContain("File not found");
  expect(await report(path.join(other, "missing.ts"))).toContain(
    "File not found",
  );
  await environment.command("pair-programmer");
  expect(await report()).toContain("coverage - off");
  expect(reviewFile).not.toHaveBeenCalled();
  await environment.emit("session_shutdown");
});

it("warns once per unconfigured external Git root only after a successful edit", async () => {
  const other = await otherCheckout(otherReviewers);
  await fsPromises.rm(path.join(other, reviewerModule.CONFIG_FILE));
  const environment = await rpcSetup();
  const input = {
    path: path.join(other, "app", "src", "line\n\u{1B}[31mfeature.ts"),
  };
  await environment.emit("tool_call", { toolName: "edit", input });
  await environment.emit("tool_result", {
    toolName: "edit",
    input,
    isError: true,
  });
  expect(environment.notify).not.toHaveBeenCalled();
  await editOutside(environment, input.path, "export const feature = 2;\n");
  await vi.waitFor(() => {
    expect(environment.notify).toHaveBeenCalledExactlyOnceWith(
      expect.stringContaining(
        "line??[31mfeature.ts: no local pair-programmer.reviewers.json",
      ),
      "warning",
    );
  });
  await editOutside(
    environment,
    path.join(other, "another.ts"),
    "export {};\n",
  );
  const config = path.join(
    await fsPromises.realpath(other),
    reviewerModule.CONFIG_FILE,
  );
  await advanceReviews(() => {
    expect(sourceReadFinished.get(config)).toBe(5);
  });
  await environment.command("pair-coverage");
  expect(loggedWith("review.skipped", "missing_configuration")).toHaveLength(1);
  expect(environment.notify).toHaveBeenCalledTimes(2);
  expect(environment.notify).toHaveBeenLastCalledWith(
    expect.stringContaining(
      `${await sessionPath(environment.cwd, other)}: no configuration, not reviewed`,
    ),
    "info",
  );
  expect(reviewFile).not.toHaveBeenCalled();
  await environment.emit("session_shutdown");
});

it("reviews a file in another checkout with that checkout's reviewers, against its state before the first edit", async () => {
  const environment = await setup();
  const other = await otherCheckout(otherReviewers);
  const file = path.join(other, "app", "src", "feature.ts");
  const capture = vi.spyOn(changeEvidence, "captureBaseline");
  const dispose = vi.spyOn(changeEvidence.TaskBaseline.prototype, "dispose");
  vi.mocked(reviewFile).mockResolvedValue([
    {
      line: 2,
      title: "Other finding",
      quote: "second",
      evidence: "From the other checkout",
    },
  ]);
  await editOutside(
    environment,
    file,
    "export const feature = 1;\nexport const second = 2;\n",
  );
  await editOutside(
    environment,
    path.join(other, "notes.ts"),
    "export const notes = true;\n",
  );
  await advanceReviews(() => {
    expect(findings(environment.entries)).toHaveLength(1);
    expect(loggedWith("review.skipped", "no_matching_reviewer")).toHaveLength(
      1,
    );
  });
  const identity = await sessionPath(environment.cwd, file);
  expect(identity).toMatch(/^\.\.\/pair-programmer-other-/u);
  expect(capture).toHaveBeenCalledOnce();
  expect(reviewFile).toHaveBeenCalledOnce();
  expect(vi.mocked(reviewFile).mock.calls[0]?.[0]).toMatchObject({
    file: identity,
    prompt: "Review the other checkout",
    changes: {
      status: "available",
      hunks: [{ start: 2, added: 1, removed: [] }],
    },
  });
  expect(findings(environment.entries)[0]).toMatchObject({
    file: identity,
    title: "Other finding",
  });
  await environment.emit("session_shutdown");
  const otherRoot = await fsPromises.realpath(other);
  await vi.waitFor(() => {
    expect(
      dispose.mock.contexts.flatMap((baseline) =>
        baseline instanceof changeEvidence.TaskBaseline ? [baseline.root] : [],
      ),
    ).toContain(otherRoot);
  });
  capture.mockRestore();
  dispose.mockRestore();
});

it("records another checkout before a write creates a folder in it, so the new file is all change", async () => {
  const environment = await setup();
  const other = await otherCheckout(otherReviewers);
  const file = path.join(other, "app", "src", "new", "deep", "added.ts");
  vi.mocked(reviewFile).mockResolvedValue([]);
  await editOutside(
    environment,
    file,
    "export const added = 1;\nexport const more = 2;\n",
  );
  await advanceReviews(() => {
    expect(reviewFile).toHaveBeenCalledOnce();
  });
  expect(vi.mocked(reviewFile).mock.calls[0]?.[0]).toMatchObject({
    file: await sessionPath(environment.cwd, file),
    changes: {
      status: "available",
      hunks: [{ start: 1, added: 3, removed: [] }],
    },
  });
  await environment.emit("session_shutdown");
});

it.each(["unannounced", "uncaptured"] as const)(
  "reviews the whole file of another checkout whose state before the edit is %s",
  async (moment) => {
    const environment = await setup();
    const other = await otherCheckout(otherReviewers);
    const file = path.join(other, "app", "src", "feature.ts");
    const capture = vi
      .spyOn(changeEvidence, "captureBaseline")
      .mockResolvedValueOnce({ status: "unavailable", reason: "timeout" });
    vi.mocked(reviewFile).mockResolvedValue([]);
    if (moment === "uncaptured")
      await environment.emit("tool_call", {
        toolName: "write",
        input: { path: file },
      });
    await fsPromises.writeFile(file, "export const feature = 2;\n");
    await environment.emit("tool_result", {
      toolName: "write",
      input: { path: file },
      isError: false,
    });
    await advanceReviews(() => {
      expect(reviewFile).toHaveBeenCalledOnce();
    });
    expect(vi.mocked(reviewFile).mock.calls[0]?.[0].changes).toEqual({
      status: "unavailable",
      reason: "Task baseline is unavailable",
    });
    expect(capture).toHaveBeenCalledTimes(moment === "uncaptured" ? 1 : 0);
    await environment.emit("session_shutdown");
    capture.mockRestore();
  },
);

it("leaves files outside the session unreviewed without a valid config there, and warns once per invalid config", async () => {
  const environment = await setup();
  environment.notify.mockClear();
  const broken = await otherCheckout("{");
  await editOutside(
    environment,
    path.join(broken, "app", "src", "feature.ts"),
    "export const feature = 2;\n",
  );
  await editOutside(
    environment,
    path.join(broken, "notes.ts"),
    "export const notes = true;\n",
  );
  await environment.emit("tool_result", {
    toolName: "write",
    input: { path: path.join(broken, "missing", "change.ts") },
    isError: false,
  });
  expect(
    await environment.emit("tool_call", { toolName: "write", input: {} }),
  ).toBeUndefined();
  await vi.advanceTimersByTimeAsync(150);
  expect(reviewFile).not.toHaveBeenCalled();
  expect(environment.notify).toHaveBeenCalledExactlyOnceWith(
    expect.stringContaining("invalid JSON"),
    "warning",
  );
  expect(loggedWith("review.skipped", "configuration_failed")).toHaveLength(1);
  await environment.emit("session_shutdown");
});

it("reviews a write through the canonical path of an aliased working directory as a session file", async () => {
  const environment = await setup("pi", true);
  const file = path.join(path.dirname(environment.cwd), "sub", "change.ts");
  const capture = vi.spyOn(changeEvidence, "captureBaseline");
  vi.mocked(reviewFile).mockResolvedValue([]);
  await editOutside(environment, file, "export const value = 1;\n");
  await advanceReviews(() => {
    expect(reviewFile).toHaveBeenCalledTimes(2);
  });
  expect(
    vi
      .mocked(reviewFile)
      .mock.calls.every(([request]) => request.file === "sub/change.ts"),
  ).toBe(true);
  expect(capture).not.toHaveBeenCalled();
  await environment.emit("session_shutdown");
  capture.mockRestore();
});

it.each([
  {
    host: "pi",
    active: ["read", "write"],
    expected: ["read", "write", "pair_programmer_decide"],
  },
  {
    host: "pi",
    active: ["pair_programmer_decide", "read"],
    expected: ["pair_programmer_decide", "read"],
  },
  { host: "omp", active: ["read"], expected: ["read"] },
] as const)(
  "$host keeps the decision tool active next to $active",
  async ({ host, active, expected }) => {
    activeTools = [...active];
    const environment = await setup(host);
    expect(activeTools).toEqual(expected);
    await environment.emit("session_shutdown");
  },
);

it("turns itself off with a warning when the tool allowlist leaves out its decision tool", async () => {
  activeTools = ["read", "write"];
  allowedTools = ["read", "write"];
  const environment = await setup();
  expect(activeTools).toEqual(["read", "write"]);
  expect(environment.notify).toHaveBeenCalledExactlyOnceWith(
    "Pair Programmer is off: the tools allowed in this session leave out pair_programmer_decide.",
    "warning",
  );
  expect(environment.setStatus).toHaveBeenLastCalledWith(
    "pair-programmer",
    "Pair Programmer: off",
  );
  expect(loggedWith("extension.toggle", "decision_tool_unavailable")).toEqual([
    expect.objectContaining({ outcome: "off" }),
  ]);
  const file = path.join(environment.cwd, "change.ts");
  await fsPromises.writeFile(file, inheritedSource);
  await environment.emit("tool_result", {
    toolName: "write",
    input: { path: file },
    isError: false,
  });
  await vi.advanceTimersByTimeAsync(150);
  expect(reviewFile).not.toHaveBeenCalled();
  await environment.emit("session_start");
  expect(environment.notify).toHaveBeenCalledOnce();
  await environment.emit("session_shutdown");
});

it("warns when no config applies the default reviewer", async () => {
  const environment = await setup("pi", false, true);
  expect(environment.notify).toHaveBeenCalledExactlyOnceWith(
    `Pair Programmer found no pair-programmer.reviewers.json from ${environment.cwd} up to ${environment.cwd}, so the default reviewer reviews every file.`,
    "warning",
  );
  expect(loggedWith("session.configured", "default_configuration")).toEqual([
    expect.objectContaining({ count: 1 }),
  ]);
  await environment.emit("session_shutdown");
});

it("requires itself in the pi-subagents children of each session and releases it on shutdown", async () => {
  let sessionId = "parent-session";
  const environment = await setup(
    "pi",
    false,
    false,
    withSessionId(() => sessionId),
  );
  const entry = {
    id: "pi-pair-programmer",
    path: await fsPromises.realpath(extensionEntry),
  };
  expect(requiredChildren("parent-session")).toEqual([entry]);
  expect(Object.isFrozen(requiredChildren("parent-session"))).toBe(true);
  sessionId = "next-session";
  await environment.emit("session_start");
  expect(requiredChildren("parent-session")).toBeUndefined();
  expect(requiredChildren("next-session")).toEqual([entry]);
  await environment.emit("session_shutdown");
  expect(requiredChildren("next-session")).toBeUndefined();
  await environment.emit("session_start");
  const replacement = Object.freeze([{ id: "other", path: "/other.ts" }]);
  (
    Reflect.get(globalThis, childRegistryKey) as {
      bySession: Map<string, unknown>;
    }
  ).bySession.set("next-session", replacement);
  await environment.emit("session_shutdown");
  expect(requiredChildren("next-session")).toBe(replacement);
  expect(environment.notify).not.toHaveBeenCalled();
  expect(loggedWith("session.subagents", "registered")).toHaveLength(3);
});

it("keeps another registration that already loads it in children", async () => {
  const existing = Object.freeze([
    Object.freeze({
      id: "pi-pair-programmer",
      path: await fsPromises.realpath(extensionEntry),
    }),
  ]);
  Reflect.set(globalThis, childRegistryKey, {
    version: 1,
    bySession: new Map([["parent-session", existing]]),
  });
  const environment = await setup(
    "pi",
    false,
    false,
    withSessionId(() => "parent-session"),
  );
  await environment.emit("session_shutdown");
  expect(requiredChildren("parent-session")).toBe(existing);
  expect(environment.notify).not.toHaveBeenCalled();
});

it.each([
  {
    registry: {
      version: 1,
      bySession: new Map([
        ["parent-session", [{ id: "other", path: "/other.ts" }]],
      ]),
    },
    warning:
      "Pair Programmer does not load in subagents: another extension already requires child extensions for this session.",
    reasonCode: "conflict",
  },
  {
    registry: { version: 2, bySession: new Map() },
    warning:
      "Pair Programmer does not load in subagents: the pi-subagents registry has an unknown format.",
    reasonCode: "unsupported",
  },
])(
  "warns when it cannot require itself in children ($reasonCode)",
  async ({ registry, warning, reasonCode }) => {
    Reflect.set(globalThis, childRegistryKey, registry);
    const environment = await setup(
      "pi",
      false,
      false,
      withSessionId(() => "parent-session"),
    );
    expect(environment.notify).toHaveBeenCalledExactlyOnceWith(
      warning,
      "warning",
    );
    expect(loggedWith("session.subagents", reasonCode)).toHaveLength(1);
    await environment.emit("session_shutdown");
    expect(Reflect.get(globalThis, childRegistryKey)).toBe(registry);
  },
);

it("makes a headless agent decide findings from reviews still running when it tries to settle", async () => {
  const environment = await setup("pi", false, false, headless);
  const file = path.join(environment.cwd, "change.ts");
  await fsPromises.writeFile(file, inheritedSource);
  const review = Promise.withResolvers<ProposedFinding[]>();
  vi.mocked(reviewFile)
    .mockReturnValueOnce(review.promise)
    .mockResolvedValue([]);
  await environment.emit("tool_result", {
    toolName: "write",
    input: { path: file },
    isError: false,
  });
  await environment.emit("turn_end");
  const earlier = { type: "custom", customType: "other", data: 1 };
  const settling = beginSettle(environment, [earlier]);
  await advanceReviews(() => {
    expect(reviewFile).toHaveBeenCalledTimes(2);
  });
  expect(settling.result()).toBeUndefined();
  review.resolve([inheritedProposal]);
  await advanceReviews(() => {
    expect(settling.result()).toBeDefined();
  });
  expect(settling.result()?.value).toEqual({
    entries: [
      earlier,
      {
        type: "custom_message",
        customType: "pair-programmer-findings",
        content: expect.stringContaining(
          "Inherited null dereference",
        ) as unknown,
        display: false,
      },
    ],
    continue: true,
  });
  expect(environment.sendMessage).not.toHaveBeenCalled();
  expect(
    await environment.emit("tool_call", { toolName: "bash", input: {} }),
  ).toMatchObject({ block: true });
  expect(await settled(environment)).toBeUndefined();
  expect(loggedWith("delivery.settle", "already_presented")).toHaveLength(1);
  const [finding] = findings(environment.entries);
  expect(
    (
      await environment.decide("decision", {
        findingId: finding?.id ?? "",
        decision: "reject",
        reason: "The profile is never rendered without a user",
      })
    ).details.saved,
  ).toBe(true);
  expect(await settled(environment)).toBeUndefined();
  expect(loggedWith("delivery.settle", "no_findings_ready")).toHaveLength(1);
  await environment.emit("session_shutdown");
});

it("lets a headless agent settle once the longest review wait has passed", async () => {
  const environment = await setup("pi", false, false, headless);
  const file = path.join(environment.cwd, "change.ts");
  await fsPromises.writeFile(file, inheritedSource);
  vi.mocked(reviewFile).mockReturnValue(
    Promise.withResolvers<ProposedFinding[]>().promise,
  );
  await environment.emit("tool_result", {
    toolName: "write",
    input: { path: file },
    isError: false,
  });
  const settling = beginSettle(environment);
  await advanceReviews(() => {
    expect(reviewFile).toHaveBeenCalledTimes(2);
  });
  await vi.advanceTimersByTimeAsync(180_000);
  await settling.finished;
  expect(settling.result()?.value).toBeUndefined();
  expect(loggedWith("delivery.settle", "settle_timeout")).toEqual([
    expect.objectContaining({ count: 0 }),
  ]);
  await environment.emit("session_shutdown");
});

it.each(["aborted", "switched", "disabled", "interactive"] as const)(
  "does not hold a settling agent that is %s",
  async (state) => {
    const environment = await setup(
      "pi",
      false,
      false,
      state === "interactive" ? undefined : headless,
    );
    const file = path.join(environment.cwd, "change.ts");
    await fsPromises.writeFile(file, inheritedSource);
    const review = Promise.withResolvers<ProposedFinding[]>();
    vi.mocked(reviewFile).mockReturnValue(review.promise);
    await environment.emit("tool_result", {
      toolName: "write",
      input: { path: file },
      isError: false,
    });
    await advanceReviews(() => {
      expect(reviewFile).toHaveBeenCalledTimes(2);
    });
    if (state === "aborted")
      Object.assign(environment.ctx, { signal: AbortSignal.abort() });
    if (state === "disabled") await environment.command("pair-programmer");
    const settling = beginSettle(environment);
    if (state === "switched") await environment.emit("session_before_switch");
    await advanceReviews(() => {
      expect(settling.result()).toBeDefined();
    });
    expect(settling.result()?.value).toBeUndefined();
    expect(lifecycleLog).not.toHaveBeenCalledWith(
      "delivery.settle",
      expect.anything(),
    );
    review.resolve([]);
    await environment.emit("session_shutdown");
  },
);

it("reviews files a headless agent changed outside write and edit before it settles", async () => {
  const environment = await setup("pi", false, false, async (cwd, ctx) => {
    await fsPromises.writeFile(
      path.join(cwd, "tracked.ts"),
      "export const tracked = 1;\n",
    );
    await fsPromises.writeFile(
      path.join(cwd, "dirty.ts"),
      "export const dirty = 1;\n",
    );
    await fsPromises.writeFile(
      path.join(cwd, "removed.ts"),
      "export const removed = 1;\n",
    );
    await headlessRepository(cwd, ctx);
    await fsPromises.writeFile(
      path.join(cwd, "dirty.ts"),
      "export const dirty = 2;\n",
    );
  });
  vi.mocked(reviewFile).mockResolvedValue([]);
  const reviewedFiles = (): string[] =>
    vi
      .mocked(reviewFile)
      .mock.calls.map(([request]) => request.file)
      .toSorted((left, right) => left.localeCompare(right));
  await environment.emit("turn_end");
  expect(await settled(environment)).toBeUndefined();
  expect(reviewFile).not.toHaveBeenCalled();

  await fsPromises.writeFile(
    path.join(environment.cwd, "tracked.ts"),
    "export const tracked = 2;\n",
  );
  await fsPromises.writeFile(
    path.join(environment.cwd, "created.ts"),
    "export const created = true;\n",
  );
  await fsPromises.rm(path.join(environment.cwd, "removed.ts"));
  await environment.emit("turn_end");
  expect(await settled(environment)).toBeUndefined();
  expect(reviewedFiles()).toEqual([
    "created.ts",
    "created.ts",
    "tracked.ts",
    "tracked.ts",
  ]);
  expect(loggedWith("workspace.changed", "external_change")).toEqual([
    expect.objectContaining({ count: 2 }),
  ]);

  await fsPromises.writeFile(
    path.join(environment.cwd, "tracked.ts"),
    "export const tracked = 3;\n",
  );
  await environment.emit("tool_result", {
    toolName: "edit",
    input: { path: "tracked.ts" },
    isError: false,
  });
  await environment.emit("turn_end");
  expect(await settled(environment)).toBeUndefined();
  expect(reviewFile).toHaveBeenCalledTimes(6);
  await environment.emit("session_shutdown");
});

it("leaves a subagent's reviewed changes to the subagent", async () => {
  const parent = await setup("pi", false, false, headlessRepository);
  const child = await setup("pi", false, true, (_cwd, ctx) => {
    Object.assign(ctx, { cwd: parent.cwd, hasUI: false });
    return Promise.resolve();
  });
  vi.mocked(reviewFile).mockResolvedValue([]);
  await fsPromises.writeFile(
    path.join(parent.cwd, "delegated.ts"),
    "export const delegated = true;\n",
  );
  await child.emit("tool_result", {
    toolName: "write",
    input: { path: "delegated.ts" },
    isError: false,
  });
  await advanceReviews(() => {
    expect(reviewFile).toHaveBeenCalledTimes(2);
  });
  await fsPromises.writeFile(
    path.join(parent.cwd, "scripted.ts"),
    "export const scripted = true;\n",
  );
  await parent.emit("turn_end");
  expect(await settled(parent)).toBeUndefined();
  expect(
    vi.mocked(reviewFile).mock.calls.map(([request]) => request.file),
  ).toEqual(["delegated.ts", "delegated.ts", "scripted.ts", "scripted.ts"]);
  expect(loggedWith("workspace.changed", "external_change")).toEqual([
    expect.objectContaining({ count: 1 }),
  ]);
  await child.emit("session_shutdown");
  await parent.emit("session_shutdown");
});

it("reports instead of reviewing a bulk change outside write and edit", async () => {
  const environment = await setup("pi", false, false, headlessRepository);
  await Promise.all(
    Array.from({ length: 21 }, (_, index) =>
      fsPromises.writeFile(
        path.join(environment.cwd, `bulk-${String(index)}.ts`),
        `export const bulk = ${String(index)};\n`,
      ),
    ),
  );
  await environment.emit("turn_end");
  expect(await settled(environment)).toBeUndefined();
  expect(reviewFile).not.toHaveBeenCalled();
  expect(environment.notify).toHaveBeenCalledExactlyOnceWith(
    `Pair Programmer skipped 21 files changed outside write and edit in ${path.basename(environment.cwd)}: it reviews at most 20 per repository at once.`,
    "warning",
  );
  expect(loggedWith("workspace.changed", "bulk_change")).toEqual([
    expect.objectContaining({ count: 21 }),
  ]);
  await environment.emit("turn_end");
  expect(await settled(environment)).toBeUndefined();
  expect(reviewFile).not.toHaveBeenCalled();
  await environment.emit("session_shutdown");
});

it("ignores changed entries that are not small regular files", async () => {
  const environment = await setup("pi", false, false, headlessRepository);
  const files = vi.spyOn(changeEvidence.WorkspaceChanges.prototype, "files");
  await fsPromises.writeFile(
    path.join(environment.cwd, "large.ts"),
    "x".repeat(1_000_001),
  );
  await fsPromises.mkdir(path.join(environment.cwd, "folder"));
  await fsPromises.symlink(
    path.join(environment.cwd, "folder"),
    path.join(environment.cwd, "folder-link"),
  );
  await fsPromises.symlink(
    path.join(environment.cwd, "missing.ts"),
    path.join(environment.cwd, "dangling.ts"),
  );
  await environment.emit("turn_end");
  expect(await settled(environment)).toBeUndefined();
  expect(files).toHaveBeenCalledOnce();
  expect(reviewFile).not.toHaveBeenCalled();
  expect(
    lifecycleLog.mock.calls.some(([event]) => event === "workspace.changed"),
  ).toBe(false);
  files.mockRestore();
  await environment.emit("session_shutdown");
});

it.each(["start", "turn"] as const)(
  "logs a workspace scan that fails at %s",
  async (moment) => {
    const files = vi.spyOn(changeEvidence.WorkspaceChanges.prototype, "files");
    if (moment === "start")
      files.mockRejectedValueOnce(new Error("git failed"));
    const environment = await setup("pi", false, false, headlessRepository);
    if (moment === "turn") files.mockRejectedValueOnce(new Error("git failed"));
    await fsPromises.writeFile(
      path.join(environment.cwd, "created.ts"),
      "export const created = true;\n",
    );
    await environment.emit("turn_end");
    expect(await settled(environment)).toBeUndefined();
    expect(files).toHaveBeenCalledTimes(moment === "start" ? 1 : 2);
    expect(loggedWith("workspace.changed", "scan_failed")).toHaveLength(1);
    expect(reviewFile).not.toHaveBeenCalled();
    files.mockRestore();
    await environment.emit("session_shutdown");
  },
);

it.each(["resolve", "reject"] as const)(
  "ignores a workspace snapshot that %ss after a newer session starts",
  async (outcome) => {
    const environment = await setup("pi", false, false, headlessRepository);
    const paused = Promise.withResolvers<string[]>();
    const entered = Promise.withResolvers<null>();
    const files = vi
      .spyOn(changeEvidence.WorkspaceChanges.prototype, "files")
      .mockImplementationOnce(() => {
        entered.resolve(null);
        return paused.promise;
      });
    const earlier = environment.emit("session_start");
    await entered.promise;
    await environment.emit("session_start");
    if (outcome === "resolve") paused.resolve([]);
    else paused.reject(new Error("cancelled scan"));
    await earlier;
    files.mockRestore();
    expect(loggedWith("workspace.changed", "scan_failed")).toHaveLength(0);
    vi.mocked(reviewFile).mockResolvedValue([]);
    await fsPromises.writeFile(
      path.join(environment.cwd, "created.ts"),
      "export const created = true;\n",
    );
    await environment.emit("turn_end");
    expect(await settled(environment)).toBeUndefined();
    expect(reviewFile).toHaveBeenCalledTimes(2);
    await environment.emit("session_shutdown");
  },
);

it.each(["resolve", "reject"] as const)(
  "ignores a turn scan that %ss after a newer session starts",
  async (outcome) => {
    const environment = await setup("pi", false, false, headlessRepository);
    const paused = Promise.withResolvers<string[]>();
    const entered = Promise.withResolvers<null>();
    const files = vi
      .spyOn(changeEvidence.WorkspaceChanges.prototype, "files")
      .mockImplementationOnce(() => {
        entered.resolve(null);
        return paused.promise;
      });
    await fsPromises.writeFile(
      path.join(environment.cwd, "created.ts"),
      "export const created = true;\n",
    );
    await environment.emit("turn_end");
    await environment.emit("turn_end");
    await entered.promise;
    await environment.emit("session_start");
    if (outcome === "resolve") paused.resolve(["created.ts"]);
    else paused.reject(new Error("cancelled scan"));
    expect(await settled(environment)).toBeUndefined();
    expect(files).toHaveBeenCalledTimes(2);
    files.mockRestore();
    expect(reviewFile).not.toHaveBeenCalled();
    expect(loggedWith("workspace.changed", "scan_failed")).toHaveLength(0);
    await environment.emit("session_shutdown");
  },
);

const scriptReviewers = {
  reviewers: [
    {
      model: "current",
      prompt: "Review the API",
      include: ["api/**/*.py"],
      exclude: ["**/test_*.py"],
    },
  ],
};

async function writeFiles(
  folder: string,
  files: Record<string, string>,
): Promise<void> {
  for (const [file, source] of Object.entries(files)) {
    const target = path.join(folder, file);
    await fsPromises.mkdir(path.dirname(target), { recursive: true });
    await fsPromises.writeFile(target, source);
  }
}

async function siblingRepository(
  files?: Record<string, string>,
  prefix = "pair-programmer-sibling-",
): Promise<string> {
  const directory = await fsPromises.realpath(
    await fsPromises.mkdtemp(path.join(tmpdir(), prefix)),
  );
  directories.push(directory);
  await writeFiles(directory, files ?? { "api/main.py": "first = 1\n" });
  await commitRepository(directory);
  return directory;
}

/** A headless session in its own repository that lists `siblings`. */
async function scanningWorkspace(
  siblings: readonly string[],
  host: "pi" | "omp" = "pi",
  beforeStart?: Parameters<typeof setup>[3],
): ReturnType<typeof setup> {
  return setup(host, false, true, async (cwd, ctx, emit) => {
    const canonical = await fsPromises.realpath(cwd);
    await writeFiles(cwd, {
      "api/main.py": "first = 1\n",
      [reviewerModule.CONFIG_FILE]: JSON.stringify({
        ...scriptReviewers,
        additionalRoots: siblings.map((sibling) =>
          path.relative(canonical, sibling),
        ),
      }),
    });
    await headlessRepository(cwd, ctx);
    await beforeStart?.(cwd, ctx, emit);
  });
}

async function endTurn(environment: {
  emit: (name: string, event?: unknown) => Promise<unknown>;
}): Promise<void> {
  await environment.emit("turn_end");
  expect(await settled(environment)).toBeUndefined();
}

function reviewedFiles(): string[] {
  return vi
    .mocked(reviewFile)
    .mock.calls.map(([request]) => request.file)
    .toSorted((left, right) => left.localeCompare(right));
}

it.each(["pi", "omp"] as const)(
  "%s reviews what the shell changed in an additional root since the session started",
  async (host) => {
    const sibling = await siblingRepository({
      "api/changed.py": "first = 1\n",
      "api/committed.py": "first = 1\n",
      "api/dirty.py": "first = 1\n",
      "api/unchanged.py": "first = 1\n",
    });
    await writeFiles(sibling, {
      "api/dirty.py": "first = 2\n",
      "api/untracked.py": "first = 1\n",
    });
    const environment = await scanningWorkspace([sibling], host);
    vi.mocked(reviewFile).mockResolvedValue([]);
    await endTurn(environment);
    expect(reviewFile).not.toHaveBeenCalled();

    await writeFiles(sibling, { "api/committed.py": "first = 1\nnext = 2\n" });
    await commitRepository(sibling);
    await writeFiles(sibling, {
      "api/changed.py": "first = 1\nnext = 2\n",
      "api/created.py": "first = 1\n",
      "api/test_created.py": "first = 1\n",
    });
    await endTurn(environment);
    const label = await sessionPath(environment.cwd, sibling);
    expect(reviewedFiles()).toEqual([
      `${label}/api/changed.py`,
      `${label}/api/committed.py`,
      `${label}/api/created.py`,
    ]);
    const changes = new Map(
      vi
        .mocked(reviewFile)
        .mock.calls.map(([request]) => [
          path.basename(request.file),
          request.changes,
        ]),
    );
    const appended = {
      status: "available",
      hunks: [{ start: 2, added: 1, removed: [] }],
    };
    expect(changes.get("changed.py")).toEqual(appended);
    expect(changes.get("committed.py")).toEqual(appended);
    expect(changes.get("created.py")).toEqual({
      status: "available",
      hunks: [{ start: 1, added: 2, removed: [] }],
    });

    await endTurn(environment);
    expect(reviewFile).toHaveBeenCalledTimes(3);
    expect(environment.notify).not.toHaveBeenCalled();
    await environment.emit("session_shutdown");
  },
);

it("reviews each version once when edits and shell changes mix in an additional root", async () => {
  const sibling = await siblingRepository();
  const environment = await scanningWorkspace([sibling]);
  const file = path.join(sibling, "api", "main.py");
  vi.mocked(reviewFile).mockResolvedValue([]);
  await writeFiles(sibling, { "api/scripted.py": "scripted = 1\n" });
  await editOutside(environment, file, "first = 2\n");
  await advanceReviews(() => {
    expect(reviewFile).toHaveBeenCalledOnce();
  });
  await endTurn(environment);
  const label = await sessionPath(environment.cwd, sibling);
  expect(reviewedFiles()).toEqual([
    `${label}/api/main.py`,
    `${label}/api/scripted.py`,
  ]);
  expect(vi.mocked(reviewFile).mock.calls[1]?.[0].changes).toEqual({
    status: "available",
    hunks: [{ start: 1, added: 2, removed: [] }],
  });

  await editOutside(environment, file, "first = 3\n");
  await endTurn(environment);
  expect(reviewFile).toHaveBeenCalledTimes(3);

  await editOutside(environment, file, "first=4\n");
  await fsPromises.writeFile(file, "first = 4\n");
  await endTurn(environment);
  await endTurn(environment);
  expect(
    vi.mocked(reviewFile).mock.calls.map(([request]) => request.source),
  ).toEqual(["first = 2\n", "scripted = 1\n", "first = 3\n", "first = 4\n"]);
  await environment.emit("session_shutdown");
});

it("keeps the same relative path apart in the session and each additional root", async () => {
  const first = await siblingRepository();
  const second = await siblingRepository();
  const environment = await scanningWorkspace([first, second]);
  vi.mocked(reviewFile).mockResolvedValue([]);
  await editOutside(
    environment,
    path.join(environment.cwd, "api", "main.py"),
    "first = 2\n",
  );
  await endTurn(environment);
  expect(reviewedFiles()).toEqual(["api/main.py"]);

  await writeFiles(first, { "api/main.py": "first = 2\n" });
  await endTurn(environment);
  expect(reviewedFiles()).toEqual([
    `${await sessionPath(environment.cwd, first)}/api/main.py`,
    "api/main.py",
  ]);

  await writeFiles(second, { "api/main.py": "first = 2\n" });
  await endTurn(environment);
  expect(reviewFile).toHaveBeenCalledTimes(3);
  expect(vi.mocked(reviewFile).mock.calls[2]?.[0].file).toBe(
    `${await sessionPath(environment.cwd, second)}/api/main.py`,
  );
  await environment.emit("session_shutdown");
});

it("compares files under a sibling's subfolder configurations with the session start", async () => {
  const local = (prompt: string): string =>
    JSON.stringify({
      reviewers: [{ model: "current", prompt, include: ["*.py"], exclude: [] }],
    });
  const sibling = await siblingRepository({
    "api/main.py": "first = 1\n",
    "jobs/main.py": "first = 1\n",
    [`jobs/${reviewerModule.CONFIG_FILE}`]: local("Review the jobs"),
    "tools/main.py": "first = 1\n",
    [`tools/${reviewerModule.CONFIG_FILE}`]: local("Review the tools"),
  });
  const capture = vi.spyOn(changeEvidence, "captureBaseline");
  const dispose = vi.spyOn(changeEvidence.TaskBaseline.prototype, "dispose");
  const environment = await scanningWorkspace([sibling]);
  vi.mocked(reviewFile).mockResolvedValue([]);
  const changed = "first = 1\nnext = 2\n";
  await writeFiles(sibling, {
    "api/main.py": changed,
    "jobs/main.py": changed,
  });
  await editOutside(
    environment,
    path.join(sibling, "tools", "main.py"),
    changed,
  );
  await endTurn(environment);
  const reviews = new Map(
    vi
      .mocked(reviewFile)
      .mock.calls.map(([request]) => [request.prompt, request.changes]),
  );
  expect(reviewFile).toHaveBeenCalledTimes(3);
  for (const prompt of [
    "Review the API",
    "Review the jobs",
    "Review the tools",
  ])
    expect(reviews.get(prompt)).toEqual({
      status: "available",
      hunks: [{ start: 2, added: 1, removed: [] }],
    });
  const captured = capture.mock.calls.map(([root]) => root);
  expect(captured.filter((root) => root.startsWith(sibling))).toEqual([
    sibling,
  ]);
  await environment.emit("session_shutdown");
  await vi.waitFor(() => {
    expect(
      dispose.mock.contexts.filter(
        (baseline) =>
          baseline instanceof changeEvidence.TaskBaseline &&
          baseline.root === sibling,
      ),
    ).toHaveLength(1);
  });
  capture.mockRestore();
  dispose.mockRestore();
});

it("limits bulk changes per repository and names the skipped one", async () => {
  const bulky = await siblingRepository(
    undefined,
    "pair-programmer-bulk\u{E9}-",
  );
  const small = await siblingRepository();
  const environment = await scanningWorkspace([bulky, small]);
  vi.mocked(reviewFile).mockResolvedValue([]);
  const created = (count: number): Record<string, string> =>
    Object.fromEntries(
      Array.from({ length: count }, (_, index) => [
        `api/bulk_${String(index)}.py`,
        `bulk = ${String(index)}\n`,
      ]),
    );
  await writeFiles(bulky, created(21));
  await writeFiles(small, created(20));
  await writeFiles(environment.cwd, { "api/main.py": "first = 2\n" });
  await endTurn(environment);
  expect(reviewFile).toHaveBeenCalledTimes(21);
  const label = await sessionPath(environment.cwd, bulky);
  expect(reviewedFiles().some((file) => file.startsWith(label))).toBe(false);
  expect(environment.notify).toHaveBeenCalledExactlyOnceWith(
    `Pair Programmer skipped 21 files changed outside write and edit in ${label.replaceAll("\u{E9}", "?")}: it reviews at most 20 per repository at once.`,
    "warning",
  );
  await endTurn(environment);
  expect(reviewFile).toHaveBeenCalledTimes(21);
  await environment.emit("session_shutdown");
});

it("scans only additional roots that are canonical Git roots of other repositories, once each", async () => {
  const sibling = await siblingRepository();
  const plain = await fsPromises.realpath(
    await fsPromises.mkdtemp(path.join(tmpdir(), "pair-programmer-plain-")),
  );
  directories.push(plain);
  await fsPromises.symlink(sibling, path.join(plain, "alias"), "dir");
  const open = vi.spyOn(changeEvidence.WorkspaceChanges, "open");
  let session = "";
  const environment = await setup("pi", false, true, async (cwd, ctx) => {
    session = await fsPromises.realpath(cwd);
    await writeFiles(cwd, {
      [reviewerModule.CONFIG_FILE]: JSON.stringify({
        ...scriptReviewers,
        additionalRoots: [
          sibling,
          sibling,
          session,
          plain,
          path.join(plain, "alias"),
          path.join(sibling, "api"),
          path.join(plain, "missing"),
        ].map((root) => `../${path.relative(path.dirname(session), root)}`),
      }),
    });
    await headlessRepository(cwd, ctx);
  });
  expect(open.mock.calls.map(([root]) => root)).toEqual([session, sibling]);
  vi.mocked(reviewFile).mockResolvedValue([]);
  await writeFiles(plain, { "api/main.py": "first = 2\n" });
  await writeFiles(sibling, { "api/main.py": "first = 2\n" });
  await endTurn(environment);
  expect(reviewedFiles()).toEqual([
    `${await sessionPath(environment.cwd, sibling)}/api/main.py`,
  ]);
  expect(environment.notify).not.toHaveBeenCalled();
  open.mockRestore();
  await environment.emit("session_shutdown");
});

it("scans the repository around a subfolder project without repeating the project's files", async () => {
  const environment = await setup("pi", false, true, async (cwd, ctx) => {
    await writeFiles(cwd, {
      "api/main.py": "first = 1\n",
      "packages/project/api/main.py": "first = 1\n",
      [`packages/project/${reviewerModule.CONFIG_FILE}`]: JSON.stringify({
        ...scriptReviewers,
        additionalRoots: ["../.."],
      }),
    });
    await headlessRepository(cwd, ctx);
    Object.assign(ctx, { cwd: path.join(cwd, "packages", "project") });
  });
  vi.mocked(reviewFile).mockResolvedValue([]);
  await writeFiles(environment.cwd, {
    "api/main.py": "first = 2\n",
    "packages/project/api/main.py": "first = 2\n",
  });
  await endTurn(environment);
  expect(reviewedFiles()).toEqual(["../../api/main.py", "api/main.py"]);
  expect(loggedWith("workspace.changed", "external_change")).toEqual([
    expect.objectContaining({ count: 1 }),
    expect.objectContaining({ count: 1 }),
  ]);
  await environment.emit("session_shutdown");
});

it.each([
  { problem: "failing", moment: "start" },
  { problem: "failing", moment: "turn" },
  { problem: "slow", moment: "start" },
  { problem: "slow", moment: "turn" },
] as const)(
  "keeps scanning the other repositories next to one $problem at $moment",
  async ({ problem, moment }) => {
    const broken = await siblingRepository();
    const healthy = await siblingRepository();
    const prototype = changeEvidence.WorkspaceChanges.prototype;
    const original = Object.getOwnPropertyDescriptor(prototype, "files")
      ?.value as changeEvidence.WorkspaceChanges["files"];
    let breaking = moment === "start";
    const files = vi
      .spyOn(prototype, "files")
      .mockImplementation(async function (
        this: changeEvidence.WorkspaceChanges,
        signal,
      ) {
        if (!breaking || this.root !== broken)
          return original.call(this, signal);
        if (problem === "failing") throw new Error("git failed");
        await new Promise((resolve) => {
          signal.addEventListener("abort", resolve);
        });
        return ["api/main.py"];
      });
    const expire = AbortSignal.timeout.bind(AbortSignal);
    const timeout = vi
      .spyOn(AbortSignal, "timeout")
      .mockImplementation(() => expire(1500));
    const environment = await scanningWorkspace([broken, healthy]);
    breaking = moment === "turn";
    vi.mocked(reviewFile).mockResolvedValue([]);
    for (const folder of [environment.cwd, broken, healthy])
      await writeFiles(folder, { "api/main.py": "first = 2\n" });
    await environment.emit("turn_end");
    await vi.waitFor(
      () => {
        expect(loggedWith("workspace.changed", "scan_failed")).toHaveLength(1);
      },
      { timeout: 4000 },
    );
    expect(await settled(environment)).toBeUndefined();
    const label = await sessionPath(environment.cwd, healthy);
    expect(reviewedFiles()).toEqual([`${label}/api/main.py`, "api/main.py"]);
    files.mockRestore();
    timeout.mockRestore();
    if (moment === "turn") {
      await endTurn(environment);
      expect(reviewFile).toHaveBeenCalledTimes(3);
    }
    await environment.emit("session_shutdown");
  },
);

it("keeps the sibling baselines across a tree change and renews them for another session", async () => {
  const sibling = await siblingRepository();
  const capture = vi.spyOn(changeEvidence, "captureBaseline");
  const captures = (): number =>
    capture.mock.calls.filter(([root]) => root === sibling).length;
  const environment = await scanningWorkspace([sibling]);
  expect(captures()).toBe(1);
  vi.mocked(reviewFile).mockResolvedValue([]);
  await writeFiles(sibling, { "api/main.py": "first = 1\nnext = 2\n" });
  await environment.emit("session_before_tree");
  await environment.emit("session_tree");
  expect(captures()).toBe(1);
  await endTurn(environment);
  expect(reviewFile).not.toHaveBeenCalled();
  await writeFiles(sibling, { "api/main.py": "first = 1\nnext = 3\n" });
  await endTurn(environment);
  expect(vi.mocked(reviewFile).mock.calls[0]?.[0].changes).toEqual({
    status: "available",
    hunks: [{ start: 2, added: 1, removed: [] }],
  });

  environment.activateStatsJournal("resumed-session");
  await environment.emit("session_start", { reason: "resume" });
  expect(captures()).toBe(2);
  await writeFiles(sibling, {
    "api/main.py": "first = 1\nnext = 3\nlast = 4\n",
  });
  await endTurn(environment);
  expect(vi.mocked(reviewFile).mock.calls[1]?.[0].changes).toEqual({
    status: "available",
    hunks: [{ start: 3, added: 1, removed: [] }],
  });
  await environment.emit("session_shutdown");
  capture.mockRestore();
});

it("captures nothing for a sibling whose session ended while its root was checked", async () => {
  const sibling = await siblingRepository();
  const environment = await scanningWorkspace([sibling]);
  const paused = Promise.withResolvers<string>();
  const entered = Promise.withResolvers<null>();
  const toplevel = vi
    .spyOn(changeEvidence, "gitToplevel")
    .mockImplementationOnce(() => {
      entered.resolve(null);
      return paused.promise;
    });
  const capture = vi.spyOn(changeEvidence, "captureBaseline");
  environment.activateStatsJournal("ended-session");
  const starting = environment.emit("session_start", { reason: "new" });
  await entered.promise;
  await environment.emit("session_shutdown");
  paused.resolve(sibling);
  await starting;
  expect(capture.mock.calls.map(([root]) => root)).not.toContain(sibling);
  toplevel.mockRestore();
  capture.mockRestore();
  await environment.emit("turn_end");
  expect(reviewFile).not.toHaveBeenCalled();
});

it("drops a turn scan whose last file is read after a newer session starts", async () => {
  const environment = await scanningWorkspace([]);
  const file = path.join(
    await fsPromises.realpath(environment.cwd),
    "api",
    "main.py",
  );
  await writeFiles(environment.cwd, { "api/main.py": "first = 2\n" });
  const reads = sourceReadCalls.get(file) ?? 0;
  const paused = Promise.withResolvers<null>();
  sourceReadPauses.set(file, [paused.promise]);
  await environment.emit("turn_end");
  await vi.waitFor(() => {
    expect(sourceReadCalls.get(file)).toBe(reads + 1);
  });
  await environment.emit("session_start");
  paused.resolve(null);
  expect(await settled(environment)).toBeUndefined();
  expect(reviewFile).not.toHaveBeenCalled();
  expect(lifecycleLog).not.toHaveBeenCalledWith(
    "workspace.changed",
    expect.anything(),
  );
  await environment.emit("session_shutdown");
});

it("reviews an edit in a configured folder outside Git against its state before the edit", async () => {
  const folder = await fsPromises.mkdtemp(
    path.join(tmpdir(), "pair-programmer-plain-"),
  );
  directories.push(folder);
  await writeFiles(folder, {
    "feature.ts": "first = 1\n",
    [reviewerModule.CONFIG_FILE]: JSON.stringify({
      reviewers: [
        {
          model: "current",
          prompt: "Review the folder",
          include: ["*.ts"],
          exclude: [],
        },
      ],
    }),
  });
  const environment = await setup();
  vi.mocked(reviewFile).mockResolvedValue([]);
  await editOutside(
    environment,
    path.join(folder, "feature.ts"),
    "first = 1\nnext = 2\n",
  );
  await advanceReviews(() => {
    expect(reviewFile).toHaveBeenCalledOnce();
  });
  expect(vi.mocked(reviewFile).mock.calls[0]?.[0].changes).toEqual({
    status: "available",
    hunks: [{ start: 2, added: 1, removed: [] }],
  });
  await environment.emit("session_shutdown");
});
