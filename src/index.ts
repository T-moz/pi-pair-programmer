import { createHash, randomUUID } from "node:crypto";
import { readFile, realpath, stat } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type {
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { z } from "zod";
import {
  buildChangeEvidence,
  captureBaseline,
  lineChanges,
  WorkspaceChanges,
  type TaskBaseline,
} from "./change-evidence.js";
import { requireInChildSessions } from "./child-extensions.js";
import { looksUpFiles } from "./file-lookup.js";
import { FindingAdmission, findingId } from "./finding-admission.js";
import { createPairLogger, type PairLogger } from "./logger.js";
import type { ModelCallObserver } from "./model-usage.js";
import {
  SessionAccounting,
  STATS_ENTRY,
  type JudgmentObserver,
  type PairStats,
  type ReviewOutcome,
} from "./pair-stats.js";
import {
  coverageLines,
  ReportView,
  statsLines,
  terminalLabel,
} from "./report-view.js";
import {
  isInherited,
  reviewFile,
  ReviewTimeoutError,
  type Host,
} from "./review-runner.js";
import { ReviewStore, type Finding } from "./review-store.js";
import {
  CONFIG_FILE,
  gitRoot,
  isRepositoryRoot,
  loadReviewers,
  matchingReviewers,
  reviewerKey,
  usesFileTools,
  type ReviewerConfig,
  type SessionSetup,
  type SharedReviewers,
} from "./reviewers.js";

const MAX_DELIVERY = 4;
const DECISION_TOOL = "pair_programmer_decide";
const WAKE_COALESCE_MS = 250;
const SETTLE_TIMEOUT_MS = 180_000;
const SETTLE_POLL_MS = 100;
const MAX_EXTERNAL_CHANGES = 20;
const SIBLING_SCAN_TIMEOUT_MS = 5000;
const STATUS_POLL_MS = 250;
const MAX_SCANNED_BYTES = 1_000_000;
const EXTENSION_PATH = fileURLToPath(import.meta.url);
const REVIEWED_KEY = Symbol.for("pi-pair-programmer.reviewed-revisions.v1");

const ToolPathSchema = z.string();
const ContinuingRunSchema = z.object({ willContinue: z.literal(true) });

const DecisionParameters = Type.Object({
  findingId: Type.String({ minLength: 1 }),
  decision: Type.Union([Type.Literal("accept"), Type.Literal("reject")]),
  reason: Type.String({ minLength: 1 }),
});

interface Checkout {
  /** Folder the baseline covers: the Git root for `additionalRoots`. */
  root: string;
  baseline?: Promise<TaskBaseline | undefined>;
  capture: AbortController;
}

interface ReviewLocation {
  file: string;
  fullPath: string;
  externalFolder: string | undefined;
}

interface CheckoutScope {
  setup: SessionSetup;
  repository: string;
}

interface ReviewScope extends CheckoutScope {
  checkoutFile: string;
}

interface ReviewTarget extends ReviewLocation, ReviewScope {
  checkout: Checkout | undefined;
}

interface ReviewJob extends ReviewTarget {
  id: string;
  stats: PairStats;
  revision: string;
  source: string;
  model: string;
  reviewer: ReviewerConfig;
  session: number;
  version: number;
  key: string;
  host: Host;
  cwd: string;
  ctx: ExtensionContext;
}

function isFreshSession(
  reason: string | undefined,
  header: { parentSession?: string } | null | undefined,
  entries: readonly { type: string }[] | undefined,
): boolean {
  if (
    header === undefined ||
    header === null ||
    header.parentSession !== undefined
  )
    return false;
  return (
    [undefined, "startup", "new"].includes(reason) &&
    entries?.every((entry) =>
      [
        "model_change",
        "thinking_level_change",
        "mode_change",
        "service_tier_change",
      ].includes(entry.type),
    ) === true
  );
}

function decisionInteraction(
  toolName: string,
  input: Record<string, unknown>,
): boolean {
  if (toolName === DECISION_TOOL) return true;
  if (toolName !== "read" && toolName !== "write") return false;
  const target = input["path"];
  if (typeof target !== "string") return false;
  const device = target.trim();
  return (
    device.slice(0, 5).toLowerCase() === "xd://" &&
    device.slice(5) === DECISION_TOOL
  );
}

function rpc(ctx: ExtensionContext | undefined): ctx is ExtensionContext {
  return (ctx as Partial<ExtensionContext> | undefined)?.mode === "rpc";
}

function hostOf(ctx: ExtensionContext): Host {
  return typeof ctx.modelRegistry.streamSimple === "function" ? "pi" : "omp";
}

function idle(ctx: ExtensionContext): boolean {
  try {
    return ctx.isIdle();
  } catch {
    return false;
  }
}

function posixRelative(folder: string, target: string): string {
  return path.relative(folder, target).split(path.sep).join("/");
}

function within(folder: string, target: string): string | undefined {
  const relative = posixRelative(folder, target);
  return !relative ||
    relative.startsWith("../") ||
    relative === ".." ||
    path.isAbsolute(relative)
    ? undefined
    : relative;
}

async function reviewableFile(file: string): Promise<boolean> {
  return (await realpath(file)) === file && (await stat(file)).isFile();
}

async function existingFolder(file: string): Promise<string> {
  for (let folder = path.dirname(file); ; folder = path.dirname(folder)) {
    try {
      return await realpath(folder);
    } catch {
      continue;
    }
  }
}

function revisionOf(source: string): string {
  return createHash("sha256").update(source).digest("hex");
}

function describe(findings: readonly Finding[]): string {
  const lines = findings.map(
    (finding) =>
      `- ${finding.id} ${finding.file}:${String(finding.line)} ${finding.title}\n  ${finding.evidence}`,
  );
  return `Review findings:\n${lines.join("\n")}\nAccept or reject every finding with pair_programmer_decide(findingId, decision, reason). You may first read or search files with the built-in tools to check a finding, but every other tool stays blocked until you decide. Give a concrete reason for each decision.`;
}

function acceptedReview(finding: Finding, reason: string): string {
  return `### Accepted review: ${finding.title}\n\n**${finding.file}:${String(finding.line)}**\n\n${finding.evidence}\n\n**Reason:** ${reason}`;
}

function located(finding: Finding): string {
  return `${finding.title} (${finding.file}:${String(finding.line)})`;
}

function acceptedNotice(finding: Finding, reason: string): string {
  return `Pair Programmer accepted: ${located(finding)}\n${finding.evidence}\nReason: ${reason}`;
}

async function loadSetup(
  cwd: string,
  shared?: SharedReviewers,
): Promise<SessionSetup> {
  try {
    return await loadReviewers(cwd, shared);
  } catch (error) {
    return {
      kind: "failed",
      root: path.resolve(cwd),
      error: String(error),
      reviewers: [],
    };
  }
}

function reviewedInProcess(): Map<string, string> {
  const existing: unknown = Reflect.get(globalThis, REVIEWED_KEY);
  if (existing instanceof Map) return existing as Map<string, string>;
  const created = new Map<string, string>();
  Reflect.set(globalThis, REVIEWED_KEY, created);
  return created;
}

function sleep(milliseconds: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, milliseconds);
  });
}

export default function pairProgrammer(pi: ExtensionAPI): void {
  // Reviewers granted tools on Pi load extensions, including this one.
  if (process.env["PI_PAIR_PROGRAMMER_REVIEWER"] === "1") return;
  const appendReviewEntry = (data: unknown): void => {
    pi.appendEntry("pair-programmer", data);
  };
  let logger: PairLogger | undefined;
  const logging = (async () => {
    logger = await createPairLogger(pi);
  })();
  const reportView = new ReportView();
  const accounting = new SessionAccounting();
  let activeContext: ExtensionContext | undefined;
  const cancelJobs = new Map<AbortController, () => void>();
  let store = new ReviewStore(appendReviewEntry);
  let admission = new FindingAdmission(store);
  let sessionSetup: SessionSetup;
  let shared: SharedReviewers;
  let requestedRoot = process.cwd();
  let root = process.cwd();
  let workspaces: readonly WorkspaceChanges[] = [];
  /** Revisions already seen, keyed by full path across every repository. */
  const observed = new Map<string, string>();
  let scanning = Promise.resolve();
  let releaseChildren: (() => void) | undefined;
  let baseline: TaskBaseline | undefined;
  let baselineSession: string | undefined;
  const checkouts = new Map<string, Checkout>();
  const reportedConfigErrors = new Set<string>();
  const missingConfigurations = new Set<string>();
  let generation = 0;
  let unresolved = 0;
  let preparing = 0;
  let nextVersion = 0;
  const versions = new Map<string, number>();
  const reviewed = new Map<string, string>();
  const timers = new Map<string, NodeJS.Timeout>();
  /** Findings sent to the agent, so that they do not wake it twice. */
  const presented = new Set<string>();
  /** Findings whose text is in a model request or a blocked call's result. */
  const seen = new Set<string>();
  let wakeTimer: NodeJS.Timeout | undefined;
  let wakePending = false;
  const controllers = new Map<AbortController, string>();
  let resetTimer: NodeJS.Timeout | undefined;
  let checkReset: (() => void) | undefined;
  let stateTimer: NodeJS.Timeout | undefined;
  let shownState: string | undefined;

  function stateText(ctx: ExtensionContext): string {
    const state = `Pair Programmer: ${store.enabled ? "on" : "off"}`;
    if (!store.enabled || !rpc(ctx)) return state;
    const { pending, outstanding } = store.summary();
    const undecided = pending + outstanding;
    return [
      state,
      ...(reviewing() ? ["reviewing"] : []),
      ...(undecided === 0
        ? []
        : [
            `${String(undecided)} ${undecided === 1 ? "finding" : "findings"} to decide`,
          ]),
    ].join(" · ");
  }

  function showState(ctx: ExtensionContext): void {
    shownState = stateText(ctx);
    ctx.ui.setStatus("pair-programmer", shownState);
  }

  function followState(ctx: ExtensionContext): void {
    if (!rpc(ctx)) return;
    stateTimer = setInterval(() => {
      if (stateText(ctx) !== shownState) showState(ctx);
    }, STATUS_POLL_MS);
    stateTimer.unref();
  }

  function stopWatching(): void {
    clearInterval(resetTimer);
    resetTimer = undefined;
    checkReset = undefined;
    clearInterval(stateTimer);
    stateTimer = undefined;
  }

  function watchResets(ctx: ExtensionContext): void {
    if (hostOf(ctx) !== "omp") return;
    const manager = ctx.sessionManager;
    let previousLeaf = manager.getLeafId();
    checkReset = () => {
      const leaf = manager.getLeafId();
      let id = leaf;
      let reset = false;
      while (id !== null && id !== previousLeaf) {
        const entry = manager.getEntry(id);
        if (entry === undefined) break;
        if ((entry.type as string) === "reset_boundary") {
          reset = true;
          break;
        }
        id = entry.parentId;
      }
      previousLeaf = leaf;
      if (!reset) return;
      stop("cleared");
      store = new ReviewStore(appendReviewEntry, manager.getBranch());
      admission = new FindingAdmission(store);
      showState(ctx);
    };
    resetTimer = setInterval(checkReset, 100);
    resetTimer.unref();
  }

  function stop(
    reasonCode: "session_change" | "shutdown" | "disabled" | "cleared",
  ): void {
    logger?.log("session.stop", {
      sessionId: accounting.stats.sessionId,
      reasonCode,
    });
    reportView.close();
    for (const cancel of cancelJobs.values()) cancel();
    cancelJobs.clear();
    accounting.retain(accounting.stats);
    generation += 1;
    unresolved = 0;
    preparing = 0;
    versions.clear();
    reviewed.clear();
    for (const timer of timers.values()) clearTimeout(timer);
    timers.clear();
    for (const controller of controllers.keys()) controller.abort();
    controllers.clear();
    clearTimeout(wakeTimer);
    wakeTimer = undefined;
    wakePending = false;
    presented.clear();
    seen.clear();
  }

  function deliverable(): readonly Finding[] {
    checkReset?.();
    return !store.enabled || unresolved > 0 || store.outstanding().length > 0
      ? []
      : store
          .ready()
          .filter((finding) => !timers.has(finding.file))
          .slice(0, MAX_DELIVERY);
  }

  function send(batch: readonly Finding[], waking: Host | undefined): void {
    let options: Parameters<ExtensionAPI["sendMessage"]>[1] = {
      deliverAs: "nextTurn",
      triggerTurn: false,
    };
    if (waking === "pi") options = { triggerTurn: true };
    else if (waking === "omp")
      options = { deliverAs: "nextTurn", triggerTurn: true };
    pi.sendMessage(
      {
        customType: "pair-programmer-findings",
        content: describe(batch),
        display: false,
      },
      options,
    );
    const ids = batch.map((finding) => finding.id);
    store.deliver(ids);
    logger?.log("delivery.sent", {
      sessionId: accounting.stats.sessionId,
      count: ids.length,
      reasonCode: waking === undefined ? "passive" : "ready",
    });
    if (waking === undefined) return;
    wakePending = true;
    for (const id of ids) presented.add(id);
  }

  function deliver(): void {
    const batch = deliverable();
    if (batch.length > 0) send(batch, undefined);
  }

  function wake(ctx: ExtensionContext, ending: boolean): void {
    checkReset?.();
    if (!store.enabled || wakePending) {
      logger?.log("delivery.wake", {
        sessionId: accounting.stats.sessionId,
        reasonCode: wakePending ? "wake_pending" : "disabled",
      });
      return;
    }
    if (!ending && !idle(ctx)) {
      logger?.log("delivery.wake", {
        sessionId: accounting.stats.sessionId,
        reasonCode: "busy",
      });
      return;
    }
    const { reasonCode, batch } = nextBatch();
    logger?.log("delivery.wake", {
      sessionId: accounting.stats.sessionId,
      reasonCode,
    });
    if (batch.length > 0) send(batch, hostOf(ctx));
  }

  function nextBatch(): {
    reasonCode:
      "ready" | "no_findings_ready" | "outstanding" | "already_presented";
    batch: readonly Finding[];
  } {
    const outstanding = store.outstanding();
    if (outstanding.length === 0) {
      const batch = deliverable();
      return {
        reasonCode: batch.length > 0 ? "ready" : "no_findings_ready",
        batch,
      };
    }
    return outstanding.some((finding) => !presented.has(finding.id))
      ? { reasonCode: "outstanding", batch: outstanding }
      : { reasonCode: "already_presented", batch: [] };
  }

  function reviewing(): boolean {
    return (
      unresolved > 0 || timers.size > 0 || preparing > 0 || cancelJobs.size > 0
    );
  }

  async function settle(ctx: ExtensionContext): Promise<readonly Finding[]> {
    const session = generation;
    const deadline = Date.now() + SETTLE_TIMEOUT_MS;
    await scanning;
    while (
      session === generation &&
      reviewing() &&
      Date.now() < deadline &&
      ctx.signal?.aborted !== true
    )
      await sleep(SETTLE_POLL_MS);
    if (
      session !== generation ||
      !store.enabled ||
      ctx.signal?.aborted === true
    )
      return [];
    const { reasonCode, batch } = nextBatch();
    logger?.log("delivery.settle", {
      sessionId: accounting.stats.sessionId,
      reasonCode: reviewing() ? "settle_timeout" : reasonCode,
      count: batch.length,
    });
    const ids = batch.map((finding) => finding.id);
    store.deliver(ids);
    for (const id of ids) presented.add(id);
    return batch;
  }

  function scheduleWake(ctx: ExtensionContext): void {
    wakeTimer ??= setTimeout(() => {
      wakeTimer = undefined;
      wake(ctx, false);
    }, WAKE_COALESCE_MS);
  }

  function start(job: ReviewJob): void {
    const controller = new AbortController();
    const started = performance.now();
    const fields = {
      sessionId: job.stats.sessionId,
      jobId: job.id,
      reviewerId: reviewerKey(job.reviewer),
      modelId: revisionOf(job.model),
    };
    const reviewState: { outcome: ReviewOutcome } = { outcome: "success" };
    let finished = false;
    const finish = (result: ReviewOutcome, settled = true): void => {
      if (finished) return;
      finished = true;
      const durationMs = performance.now() - started;
      job.stats.finish(job.id, result, durationMs, settled);
      logger?.log("review.finished", {
        ...fields,
        outcome: result,
        durationMs,
      });
    };
    const onModelCall: ModelCallObserver = (observation) => {
      job.stats.observe(job.id, observation);
      logger?.log("model.finished", {
        ...fields,
        modelId: revisionOf(
          JSON.stringify([
            observation.provider,
            observation.model,
            observation.requestedModel,
          ]),
        ),
        stage: observation.stage,
        outcome: observation.outcome,
        durationMs: observation.durationMs,
        ...observation.usage,
      });
      if (observation.stage === "review")
        reviewState.outcome = observation.outcome;
      else if (
        observation.outcome === "failed" ||
        observation.outcome === "timeout"
      ) {
        logger?.log("finding.filtered", {
          ...fields,
          stage: observation.stage,
          reasonCode:
            observation.stage === "attribution"
              ? "attribution_fallback"
              : "dedup_fallback",
        });
      }
    };
    const onJudgment: JudgmentObserver = (judgment) => {
      job.stats.judge(job.id, judgment);
      logger?.log("finding.judged", {
        ...fields,
        stage: judgment.stage,
        outcome: judgment.decision === "fail" ? "invalid" : judgment.decision,
        reasonCode: judgment.reason,
        confidence:
          judgment.stage === "attribution" ? judgment.confidence : undefined,
        probability:
          judgment.stage === "attribution"
            ? judgment.probabilities?.inherited
            : undefined,
        score: judgment.stage === "dedup" ? judgment.score : undefined,
      });
    };
    controllers.set(controller, job.key);
    cancelJobs.set(controller, () => {
      finish("cancelled", false);
    });
    job.stats.start(job.id);
    logger?.log("review.started", fields);
    void (async () => {
      try {
        const result = await runJob(
          job,
          controller.signal,
          onModelCall,
          onJudgment,
        );
        const settledOutcome =
          reviewState.outcome === "success" ? result : reviewState.outcome;
        finish(controller.signal.aborted ? "cancelled" : settledOutcome);
      } catch (error) {
        const failure =
          error instanceof ReviewTimeoutError ? "timeout" : "failed";
        finish(controller.signal.aborted ? "cancelled" : failure);
      } finally {
        job.stats.settle(job.id);
        accounting.retain(job.stats);
        controllers.delete(controller);
        cancelJobs.delete(controller);
      }
    })();
  }

  function active(job: ReviewJob): boolean {
    checkReset?.();
    return (
      store.enabled &&
      job.session === generation &&
      job.version === versions.get(job.key)
    );
  }

  async function current(job: ReviewJob): Promise<boolean> {
    if (!active(job)) return false;
    try {
      return (
        (await realpath(job.fullPath)) === job.fullPath &&
        revisionOf(await readFile(job.fullPath, "utf8")) === job.revision &&
        active(job)
      );
    } catch {
      return false;
    }
  }

  async function baselineOf(job: ReviewJob): Promise<TaskBaseline | undefined> {
    return job.checkout === undefined ? baseline : await job.checkout.baseline;
  }

  function baselineFileOf(job: ReviewJob): string {
    return job.checkout === undefined
      ? job.checkoutFile
      : posixRelative(job.checkout.root, job.fullPath);
  }

  /** Reviewers with file tools run at the root of the file's repository. */
  async function reviewLocation(
    job: ReviewJob,
  ): Promise<{ cwd: string; file: string }> {
    if (!usesFileTools(job.reviewer.tools ?? []))
      return { cwd: job.cwd, file: job.file };
    const configured = job.checkout?.root ?? root;
    const cwd = (await gitRoot(path.dirname(job.fullPath))) ?? configured;
    return { cwd, file: posixRelative(cwd, job.fullPath) };
  }

  async function runJob(
    job: ReviewJob,
    signal: AbortSignal,
    onModelCall: ModelCallObserver,
    onJudgment: JudgmentObserver,
  ): Promise<ReviewOutcome> {
    const proposed = await reviewFile({
      host: job.host,
      ...(await reviewLocation(job)),
      model: job.model,
      prompt: job.reviewer.prompt,
      source: job.source,
      changes: await lineChanges(
        await baselineOf(job),
        baselineFileOf(job),
        job.source,
        signal,
      ),
      signal,
      tools: job.reviewer.tools ?? [],
      onModelCall,
      onJudgment,
    });
    if (!(await current(job))) {
      logger?.log("review.skipped", {
        sessionId: job.stats.sessionId,
        jobId: job.id,
        reasonCode: "stale",
      });
      return "obsolete";
    }
    const reviewer = reviewerKey(job.reviewer);
    if (proposed.length === 0) {
      reviewed.set(`${job.key}:${reviewer}:${job.model}`, job.revision);
      return "success";
    }
    const scope = { file: job.file, reviewer, revision: job.revision };
    const judged = await Promise.all(
      proposed.map(async (finding) => ({
        finding,
        inherited: await isInherited({
          finding,
          evidence: await buildChangeEvidence(
            await baselineOf(job),
            baselineFileOf(job),
            job.source,
            finding.line,
            finding.quote,
            signal,
          ),
          signal,
          onModelCall,
          onJudgment: (attribution) => {
            onJudgment({
              ...attribution,
              findingId: findingId(scope, finding),
            });
          },
        }),
      })),
    );
    logger?.log("finding.filtered", {
      sessionId: job.stats.sessionId,
      jobId: job.id,
      reasonCode: "inherited",
      count: judged.filter(({ inherited }) => inherited).length,
    });
    if (signal.aborted || !(await current(job))) return "obsolete";
    const result = await admission.admit({
      ...scope,
      findings: judged.flatMap(({ finding, inherited }) =>
        inherited ? [] : [finding],
      ),
      signal,
      isCurrent: () => current(job),
      onModelCall,
      onJudgment,
    });
    logger?.log("finding.admission", {
      sessionId: job.stats.sessionId,
      jobId: job.id,
      outcome: result,
    });
    if (result === "obsolete") return "obsolete";
    if (result === "added") scheduleWake(job.ctx);
    reviewed.set(`${job.key}:${reviewer}:${job.model}`, job.revision);
    return "success";
  }

  function startReviews(
    base: Omit<ReviewJob, "model" | "reviewer" | "id" | "stats">,
    ctx: ExtensionContext,
  ): void {
    const jobs: ReviewJob[] = [];
    const keys = new Set<string>();
    const matching = matchingReviewers(base.checkoutFile, base.setup.reviewers);
    if (matching.length === 0) {
      logger?.log("review.skipped", {
        sessionId: accounting.stats.sessionId,
        reasonCode: "no_matching_reviewer",
      });
    }
    for (const reviewer of matching) {
      let model = reviewer.model;
      if (model === "current") {
        if (ctx.model === undefined) {
          logger?.log("review.skipped", {
            sessionId: accounting.stats.sessionId,
            reasonCode: "missing_model",
          });
          continue;
        }
        model = `${ctx.model.provider}/${ctx.model.id}`;
      }
      const key = `${base.file}:${reviewerKey(reviewer)}:${model}`;
      if (reviewed.get(key) === base.revision || keys.has(key)) {
        logger?.log("review.skipped", {
          sessionId: accounting.stats.sessionId,
          reasonCode: keys.has(key) ? "duplicate_config" : "unchanged",
        });
        continue;
      }
      keys.add(key);
      const id = randomUUID();
      logger?.log("review.scheduled", {
        sessionId: accounting.stats.sessionId,
        jobId: id,
      });
      jobs.push({ ...base, model, reviewer, id, stats: accounting.stats });
    }
    for (const job of jobs) start(job);
  }

  async function prepare(
    target: ReviewLocation,
    ctx: ExtensionContext,
    version: number,
    session: number,
  ): Promise<void> {
    const { file, fullPath } = target;
    checkReset?.();
    try {
      if (!(await reviewableFile(fullPath))) {
        if (
          store.enabled &&
          session === generation &&
          version === versions.get(file)
        ) {
          store.discardStale(file, "missing");
        }
        return;
      }
      const scope = await reviewScope(target);
      let checkout: Checkout | undefined;
      if (target.externalFolder !== undefined) {
        if (session !== generation || version !== versions.get(file)) return;
        checkout = checkoutOf(scope, ctx, fullPath);
        if (checkout === undefined) {
          store.discardStale(file, "missing");
          return;
        }
      }
      const source = await readFile(fullPath, "utf8");
      if (
        !store.enabled ||
        session !== generation ||
        version !== versions.get(file)
      )
        return;
      const revision = revisionOf(source);
      observed.set(fullPath, revision);
      reviewedInProcess().set(fullPath, revision);
      store.discardStale(file, revision);
      const host = hostOf(ctx);
      startReviews(
        {
          ...target,
          ...scope,
          checkout,
          revision,
          source,
          session,
          version,
          key: file,
          host,
          cwd: ctx.cwd,
          ctx,
        },
        ctx,
      );
    } catch {
      if (
        store.enabled &&
        session === generation &&
        version === versions.get(file)
      ) {
        store.discardStale(file, "missing");
      }
    }
  }

  function reportMissing(
    ctx: ExtensionContext,
    directory: string,
    file: string,
  ): void {
    if (missingConfigurations.has(directory)) return;
    missingConfigurations.add(directory);
    logger?.log("review.skipped", {
      sessionId: accounting.stats.sessionId,
      reasonCode: "missing_configuration",
    });
    ctx.ui.notify(
      terminalLabel(
        `Pair Programmer skipped ${posixRelative(root, file)}: no local ${CONFIG_FILE} and ${posixRelative(root, directory)} is not covered by additionalRoots.`,
      ),
      "warning",
    );
  }

  function checkoutAt(directory: string): Checkout {
    return (
      checkouts.get(directory) ?? {
        root: directory,
        capture: new AbortController(),
      }
    );
  }

  function checkoutOf(
    { setup, repository }: CheckoutScope,
    ctx: ExtensionContext,
    editedFile?: string,
  ): Checkout | undefined {
    if (setup.kind === "default") {
      if (editedFile !== undefined)
        reportMissing(ctx, setup.searchedUpTo, editedFile);
      return undefined;
    }
    if (setup.kind === "failed") {
      if (!reportedConfigErrors.has(setup.error)) {
        reportedConfigErrors.add(setup.error);
        logger?.log("review.skipped", {
          sessionId: accounting.stats.sessionId,
          reasonCode: "configuration_failed",
        });
        ctx.ui.notify(terminalLabel(setup.error), "warning");
      }
      return undefined;
    }
    // A configuration in a subfolder shares the baseline of its whole repository.
    const checkout =
      checkouts.get(setup.root) ??
      checkouts.get(repository) ??
      checkoutAt(setup.root);
    checkouts.set(setup.root, checkout);
    return checkout;
  }

  function inSession(folder: string): boolean {
    return folder === root || within(root, folder) !== undefined;
  }

  async function locate(
    requested: string,
  ): Promise<ReviewLocation | undefined> {
    if (within(requestedRoot, requested) === undefined) {
      const folder = await realpath(path.dirname(requested));
      if (!inSession(folder)) {
        const fullPath = path.join(folder, path.basename(requested));
        return {
          file: posixRelative(root, fullPath),
          fullPath,
          externalFolder: folder,
        };
      }
    }
    const fullPath = await realpath(requested);
    const file = within(root, fullPath);
    return file === undefined
      ? undefined
      : { file, fullPath, externalFolder: undefined };
  }

  async function checkoutScope(folder: string): Promise<CheckoutScope> {
    const setup = await loadSetup(folder, shared);
    return { setup, repository: (await gitRoot(setup.root)) ?? setup.root };
  }

  async function reviewScope(target: ReviewLocation): Promise<ReviewScope> {
    if (target.externalFolder === undefined)
      return {
        setup: sessionSetup,
        repository: root,
        checkoutFile: target.file,
      };
    const scope = await checkoutScope(target.externalFolder);
    return {
      ...scope,
      checkoutFile: posixRelative(scope.setup.root, target.fullPath),
    };
  }

  async function captureCheckout(
    checkout: Checkout,
  ): Promise<TaskBaseline | undefined> {
    const capture = await captureBaseline(
      checkout.root,
      checkout.capture.signal,
    );
    return capture.status === "available" ? capture.baseline : undefined;
  }

  async function captureBefore(
    requested: string,
    ctx: ExtensionContext,
  ): Promise<undefined> {
    const folder = await existingFolder(requested);
    if (inSession(folder)) return undefined;
    const checkout = checkoutOf(await checkoutScope(folder), ctx);
    if (checkout === undefined) return undefined;
    checkout.baseline ??= captureCheckout(checkout);
    await checkout.baseline;
    return undefined;
  }

  function prepareCheckout(
    event: { toolName: string; input: Record<string, unknown> },
    ctx: ExtensionContext,
  ): Promise<undefined> | undefined {
    if (event.toolName !== "write" && event.toolName !== "edit") return;
    const filePath = ToolPathSchema.safeParse(event.input["path"]);
    if (!filePath.success) return;
    const requested = path.resolve(ctx.cwd, filePath.data);
    return within(requestedRoot, requested) === undefined
      ? captureBefore(requested, ctx)
      : undefined;
  }

  function disposeCheckouts(): void {
    for (const checkout of new Set(checkouts.values())) {
      checkout.capture.abort();
      const captured = checkout.baseline;
      void (async () => {
        await (await captured)?.dispose();
      })();
    }
    checkouts.clear();
    reportedConfigErrors.clear();
    missingConfigurations.clear();
  }

  async function schedule(
    filePath: string,
    ctx: ExtensionContext,
    version: number,
    session: number,
  ): Promise<void> {
    const requested = path.resolve(ctx.cwd, filePath);
    const lexical = within(requestedRoot, requested);
    let target: ReviewLocation | undefined;
    try {
      target = await locate(requested);
    } catch {
      target = undefined;
    }
    if (target === undefined) {
      if (lexical !== undefined && store.enabled && session === generation)
        store.discardStale(lexical, "missing");
      return;
    }
    const { file } = target;
    if (
      !store.enabled ||
      session !== generation ||
      version < (versions.get(file) ?? 0)
    )
      return;
    if (lexical !== undefined && lexical !== file)
      store.discardStale(lexical, "missing");
    versions.set(file, version);
    for (const [controller, activeFile] of controllers) {
      if (activeFile === file) {
        cancelJobs.get(controller)?.();
        controller.abort();
      }
    }
    clearTimeout(timers.get(file));
    timers.set(
      file,
      setTimeout(() => {
        timers.delete(file);
        preparing += 1;
        void prepare(target, ctx, version, session).finally(() => {
          if (session === generation) preparing -= 1;
        });
      }, 120),
    );
  }

  function replaceBaseline(next: TaskBaseline | undefined): void {
    const previous = baseline;
    baseline = next;
    void previous?.dispose();
  }

  async function assessBaseline(
    event: { reason?: string },
    ctx: ExtensionContext,
    session: number,
  ): Promise<void> {
    const controller = new AbortController();
    controllers.set(controller, "");
    try {
      const manager = ctx.sessionManager as Partial<
        ExtensionContext["sessionManager"]
      >;
      const header = manager.getHeader?.();
      if (event.reason === "fork" || header?.id !== baselineSession) {
        replaceBaseline(undefined);
        disposeCheckouts();
        baselineSession = header?.id;
        if (isFreshSession(event.reason, header, manager.getEntries?.())) {
          const capture = await captureBaseline(root, controller.signal);
          const captured =
            capture.status === "available" ? capture.baseline : undefined;
          if (session === generation) replaceBaseline(captured);
          else void captured?.dispose();
        }
      }
    } catch {
      if (session === generation) replaceBaseline(undefined);
    } finally {
      controllers.delete(controller);
    }
  }

  async function startSession(
    event: { reason?: string },
    ctx: ExtensionContext,
  ): Promise<void> {
    stopWatching();
    activeContext = ctx;
    accounting.suspend();
    stop("session_change");
    const session = generation;
    const setup = await loadSetup(ctx.cwd);
    if (session !== generation) return;
    const resolvedRoot = await realpath(setup.root);
    if (session !== generation) return;
    requestedRoot = setup.root;
    root = resolvedRoot;
    sessionSetup = setup;
    const additionalRoots =
      setup.kind === "configured" ? setup.additionalRoots : undefined;
    shared = {
      roots: new Set(
        additionalRoots?.map((directory) => path.resolve(root, directory)),
      ),
      reviewers: setup.reviewers,
    };
    const manager = ctx.sessionManager as Partial<
      ExtensionContext["sessionManager"]
    >;
    accounting.activate(
      manager,
      (data) => {
        pi.appendEntry(STATS_ENTRY, data);
      },
      () =>
        logger?.log("extension.persistence_failed", {
          reasonCode: "persistence_failed",
        }),
    );
    store = new ReviewStore(appendReviewEntry, ctx.sessionManager.getBranch());
    admission = new FindingAdmission(store);
    showState(ctx);
    watchResets(ctx);
    followState(ctx);
    await logging;
    if (session !== generation) return;
    logger?.log("session.start", { sessionId: accounting.stats.sessionId });
    reportSetup(setup, ctx);
    if (!activateDecisions(ctx) && store.enabled) {
      store.setEnabled(false);
      showState(ctx);
      logger?.log("extension.toggle", {
        sessionId: accounting.stats.sessionId,
        outcome: "off",
        reasonCode: "decision_tool_unavailable",
      });
      ctx.ui.notify(
        `Pair Programmer is off: the tools allowed in this session leave out ${DECISION_TOOL}.`,
        "warning",
      );
    }
    requireInChildren(ctx);
    // Drops the previous session's checkouts before its first await, so the
    // sibling baselines captured next to it belong to this session.
    const assessed = assessBaseline(event, ctx, session);
    await Promise.all([assessed, watchWorkspaces(session)]);
  }

  function reportSetup(setup: SessionSetup, ctx: ExtensionContext): void {
    const sessionId = accounting.stats.sessionId;
    if (setup.kind === "failed") {
      logger?.log("review.skipped", {
        sessionId,
        reasonCode: "configuration_failed",
      });
      ctx.ui.notify(setup.error, "warning");
      return;
    }
    logger?.log("session.configured", {
      sessionId,
      reasonCode:
        setup.kind === "default" ? "default_configuration" : "configured",
      count: setup.reviewers.length,
    });
    if (setup.kind === "default") {
      ctx.ui.notify(
        `Pair Programmer found no ${CONFIG_FILE} from ${setup.root} up to ${setup.searchedUpTo}, so the default reviewer reviews every file.`,
        "warning",
      );
    }
  }

  function activateDecisions(ctx: ExtensionContext): boolean {
    if (hostOf(ctx) !== "pi") return true;
    const active = pi.getActiveTools();
    if (active.includes(DECISION_TOOL)) return true;
    pi.setActiveTools([...active, DECISION_TOOL]);
    return pi.getActiveTools().includes(DECISION_TOOL);
  }

  function requireInChildren(ctx: ExtensionContext): void {
    releaseChildren?.();
    releaseChildren = undefined;
    const manager = ctx.sessionManager as Partial<
      ExtensionContext["sessionManager"]
    >;
    const sessionId = manager.getSessionId?.();
    if (sessionId === undefined) return;
    const registration = requireInChildSessions(sessionId, EXTENSION_PATH);
    logger?.log("session.subagents", {
      sessionId: accounting.stats.sessionId,
      reasonCode: registration.status,
    });
    if (registration.status === "registered") {
      releaseChildren = registration.dispose;
      return;
    }
    ctx.ui.notify(
      registration.status === "conflict"
        ? "Pair Programmer does not load in subagents: another extension already requires child extensions for this session."
        : "Pair Programmer does not load in subagents: the pi-subagents registry has an unknown format.",
      "warning",
    );
  }

  /** A slow sibling repository must not hold up the session or the others. */
  function scanSignal(repository: string, signal: AbortSignal): AbortSignal {
    return repository === root
      ? signal
      : AbortSignal.any([signal, AbortSignal.timeout(SIBLING_SCAN_TIMEOUT_MS)]);
  }

  async function workspaceRevisions(
    changes: WorkspaceChanges,
    signal: AbortSignal,
  ): Promise<Map<string, string>> {
    const revisions = new Map<string, string>();
    for (const file of await changes.files(signal)) {
      signal.throwIfAborted();
      const fullPath = path.join(changes.root, file);
      // The session project can be a subfolder of a repository it lists.
      if (changes.root !== root && inSession(fullPath)) continue;
      try {
        const info = await stat(fullPath);
        if (info.isFile() && info.size <= MAX_SCANNED_BYTES)
          revisions.set(file, revisionOf(await readFile(fullPath, "utf8")));
      } catch {
        continue;
      }
    }
    return revisions;
  }

  async function watchWorkspaces(session: number): Promise<void> {
    workspaces = [];
    observed.clear();
    const watched = await Promise.all([
      watchWorkspace(root, session),
      ...[...shared.roots].map((directory) => watchSibling(directory, session)),
    ]);
    if (session === generation)
      workspaces = watched.filter((changes) => changes !== undefined);
  }

  async function watchSibling(
    directory: string,
    session: number,
  ): Promise<WorkspaceChanges | undefined> {
    if (
      inSession(directory) ||
      !(await isRepositoryRoot(directory)) ||
      session !== generation
    )
      return undefined;
    const checkout = checkoutAt(directory);
    checkouts.set(directory, checkout);
    checkout.baseline ??= captureCheckout(checkout);
    const [changes] = await Promise.all([
      watchWorkspace(directory, session),
      checkout.baseline,
    ]);
    return changes;
  }

  async function watchWorkspace(
    repository: string,
    session: number,
  ): Promise<WorkspaceChanges | undefined> {
    const controller = new AbortController();
    controllers.set(controller, "");
    try {
      const signal = scanSignal(repository, controller.signal);
      const changes = await WorkspaceChanges.open(repository, signal);
      if (changes === undefined) return undefined;
      const revisions = await workspaceRevisions(changes, signal);
      if (session !== generation) return undefined;
      for (const [file, revision] of revisions)
        observed.set(path.join(repository, file), revision);
      return changes;
    } catch {
      if (session === generation) {
        logger?.log("workspace.changed", {
          sessionId: accounting.stats.sessionId,
          reasonCode: "scan_failed",
        });
      }
      return undefined;
    } finally {
      controllers.delete(controller);
    }
  }

  async function scanWorkspace(
    changes: WorkspaceChanges,
    ctx: ExtensionContext,
    session: number,
  ): Promise<void> {
    const controller = new AbortController();
    controllers.set(controller, "");
    try {
      const revisions = await workspaceRevisions(
        changes,
        scanSignal(changes.root, controller.signal),
      );
      if (session !== generation) return;
      const reviewed = reviewedInProcess();
      const changed = [...revisions].filter(([file, revision]) => {
        const fullPath = path.join(changes.root, file);
        const unseen = observed.get(fullPath) !== revision;
        observed.set(fullPath, revision);
        return unseen && reviewed.get(fullPath) !== revision;
      });
      if (changed.length === 0) return;
      const bulk = changed.length > MAX_EXTERNAL_CHANGES;
      logger?.log("workspace.changed", {
        sessionId: accounting.stats.sessionId,
        reasonCode: bulk ? "bulk_change" : "external_change",
        count: changed.length,
      });
      if (bulk) {
        const repository =
          posixRelative(root, changes.root) || path.basename(root);
        ctx.ui.notify(
          terminalLabel(
            `Pair Programmer skipped ${String(changed.length)} files changed outside write and edit in ${repository}: it reviews at most ${String(MAX_EXTERNAL_CHANGES)} per repository at once.`,
          ),
          "warning",
        );
        return;
      }
      const base = changes.root === root ? requestedRoot : changes.root;
      for (const [file] of changed) track(path.join(base, file), ctx);
    } catch {
      if (session === generation) {
        logger?.log("workspace.changed", {
          sessionId: accounting.stats.sessionId,
          reasonCode: "scan_failed",
        });
      }
    } finally {
      controllers.delete(controller);
    }
  }

  function track(filePath: string, ctx: ExtensionContext): void {
    const version = ++nextVersion;
    const session = generation;
    unresolved += 1;
    void schedule(filePath, ctx, version, session)
      .finally(() => {
        if (session === generation) unresolved -= 1;
      })
      .catch(() => {
        return;
      });
  }

  function isBuiltIn(toolName: string): boolean {
    return pi
      .getAllTools()
      .some(
        (tool) =>
          tool.name === toolName && tool.sourceInfo.source === "builtin",
      );
  }

  pi.on("session_start", startSession);
  const beforeSessionChange = (): void => {
    stopWatching();
    stop("session_change");
  };
  pi.on("session_before_switch", beforeSessionChange);
  pi.on("session_before_fork", beforeSessionChange);
  pi.on("session_before_tree", beforeSessionChange);
  const onOmpBeforeBranch = pi.on.bind(pi) as unknown as (
    name: "session_before_branch",
    handler: () => void,
  ) => void;
  onOmpBeforeBranch("session_before_branch", beforeSessionChange);
  const onOmpSession = pi.on.bind(pi) as unknown as (
    name: "session_switch" | "session_branch",
    handler: (
      event: { reason?: string },
      ctx: ExtensionContext,
    ) => Promise<void>,
  ) => void;
  onOmpSession("session_switch", startSession);
  onOmpSession("session_branch", (_event, ctx) =>
    startSession({ reason: "fork" }, ctx),
  );

  pi.on("session_tree", (_event, ctx) => startSession({ reason: "tree" }, ctx));

  pi.on("session_shutdown", () => {
    stopWatching();
    stop("shutdown");
    activeContext?.ui.setStatus("pair-programmer", undefined);
    activeContext = undefined;
    accounting.suspend();
    replaceBaseline(undefined);
    disposeCheckouts();
    baselineSession = undefined;
    releaseChildren?.();
    releaseChildren = undefined;
    const sessionId = accounting.stats.sessionId;

    void (async () => {
      await logging;
      logger?.log("extension.shutdown", { sessionId });
      await logger?.close();
    })();
  });

  pi.on("tool_result", (event, ctx) => {
    checkReset?.();
    if (
      !store.enabled ||
      event.isError ||
      (event.toolName !== "write" && event.toolName !== "edit")
    )
      return;
    const filePath = ToolPathSchema.safeParse(event.input["path"]);
    if (filePath.success) track(filePath.data, ctx);
  });

  pi.on("context", (event) => {
    checkReset?.();
    if (
      event.messages.every(
        (message) =>
          message.role !== "custom" ||
          message.customType !== "pair-programmer-findings",
      )
    )
      return;
    const outstanding = store.enabled ? store.outstanding() : [];
    return {
      messages: event.messages.flatMap((message) => {
        if (
          message.role !== "custom" ||
          message.customType !== "pair-programmer-findings"
        )
          return [message];
        const relevant = outstanding.filter(
          (finding) =>
            typeof message.content === "string" &&
            message.content.includes(finding.id),
        );
        for (const finding of relevant) {
          presented.add(finding.id);
          seen.add(finding.id);
        }
        return relevant.length === 0
          ? []
          : [{ ...message, content: describe(relevant) }];
      }),
    };
  });

  pi.on("turn_end", (_event, ctx) => {
    deliver();
    const session = generation;
    const previous = scanning;
    scanning = (async () => {
      await previous;
      if (session !== generation) return;
      await Promise.all(
        workspaces.map((changes) => scanWorkspace(changes, ctx, session)),
      );
    })();
  });

  pi.on("agent_before_settle", async (event, ctx) => {
    if (ctx.hasUI || !store.enabled) return;
    const batch = await settle(ctx);
    if (batch.length === 0) return;
    return {
      entries: [
        ...event.entries,
        {
          type: "custom_message",
          customType: "pair-programmer-findings",
          content: describe(batch),
          display: false,
        },
      ],
      continue: true,
    };
  });

  pi.on("before_agent_start", () => {
    deliver();
  });

  pi.on("agent_start", () => {
    wakePending = false;
  });

  pi.on("agent_settled", (_event, ctx) => {
    wake(ctx, false);
  });

  pi.on("agent_end", (event, ctx) => {
    if (hostOf(ctx) === "omp" && !ContinuingRunSchema.safeParse(event).success)
      wake(ctx, true);
  });

  pi.on("tool_call", (event, ctx) => {
    checkReset?.();
    if (!store.enabled || decisionInteraction(event.toolName, event.input))
      return;
    deliver();
    const outstanding = store.outstanding();
    if (outstanding.length === 0) return prepareCheckout(event, ctx);
    if (
      outstanding.every((finding) => seen.has(finding.id)) &&
      looksUpFiles(event.toolName, event.input) &&
      isBuiltIn(event.toolName)
    )
      return;
    for (const finding of outstanding) {
      presented.add(finding.id);
      seen.add(finding.id);
    }
    return { block: true, reason: describe(outstanding) };
  });

  pi.registerTool({
    name: DECISION_TOOL,
    label: "Decide review finding",
    description:
      "Accept or reject one delivered review finding and explain why. You may read or search files first to check it, but must decide before using any other tool",
    parameters: DecisionParameters,
    execute(_toolCallId, params) {
      checkReset?.();
      if (!store.enabled) {
        return Promise.resolve({
          content: [{ type: "text" as const, text: "Pair Programmer is off." }],
          details: { saved: false },
        });
      }
      const finding = store.deliveredFinding(params.findingId);
      const subject =
        finding === undefined || !rpc(activeContext)
          ? params.findingId
          : `${params.findingId}: ${located(finding)}`;
      const saved = store.decide(
        params.findingId,
        params.decision,
        params.reason,
      );
      logger?.log("finding.verdict", {
        sessionId: accounting.stats.sessionId,
        outcome: saved ? params.decision : "invalid",
      });
      if (saved && params.decision === "accept" && finding !== undefined) {
        pi.sendMessage(
          {
            customType: "pair-programmer-accepted",
            content: acceptedReview(finding, params.reason),
            display: true,
          },
          { triggerTurn: false },
        );
        if (rpc(activeContext))
          activeContext.ui.notify(
            acceptedNotice(finding, params.reason),
            "info",
          );
      }
      return Promise.resolve({
        content: [
          {
            type: "text" as const,
            text: saved
              ? `Recorded ${params.decision} for ${subject}.`
              : "Unknown, already decided, or invalid finding. Decide each delivered finding with a reason.",
          },
        ],
        details: { saved },
      });
    },
  });

  pi.registerCommand("pair-programmer", {
    description: "Toggle background peer review on or off",
    handler: (_args, ctx) => {
      checkReset?.();
      const enabled = !store.enabled;
      if (!enabled) stop("disabled");
      store.setEnabled(enabled);
      showState(ctx);
      logger?.log("extension.toggle", {
        sessionId: accounting.stats.sessionId,
        outcome: enabled ? "on" : "off",
      });
      ctx.ui.notify(`Pair Programmer ${enabled ? "on" : "off"}.`, "info");
      return Promise.resolve();
    },
  });

  pi.registerCommand("pair-clear", {
    description: "Cancel reviews and clear all review findings",
    handler: (_args, ctx) => {
      checkReset?.();
      stop("cleared");
      store.clear();
      ctx.ui.notify("Pair Programmer reviews cleared.", "info");
      return Promise.resolve();
    },
  });

  async function directoryCoverage(directory: string): Promise<string[]> {
    const label = posixRelative(root, directory);
    return shared.roots.has(directory) && !(await isRepositoryRoot(directory))
      ? [`${terminalLabel(label)}: not a canonical Git root`]
      : coverageLines(label, await loadSetup(directory, shared));
  }

  async function fileCoverage(requested: string): Promise<string[]> {
    let target: ReviewLocation | undefined;
    try {
      target = await locate(requested);
      if (target === undefined || !(await reviewableFile(target.fullPath)))
        return ["Not a regular file in the review scope."];
    } catch {
      return ["File not found or inaccessible."];
    }
    const { setup, checkoutFile } = await reviewScope(target);
    return coverageLines(
      target.externalFolder === undefined
        ? "."
        : posixRelative(root, setup.root),
      setup,
      checkoutFile,
    );
  }

  pi.registerCommand("pair-coverage", {
    description:
      "Show reviewers for the workspace or one file: /pair-coverage [file]",
    handler: async (args, ctx) => {
      const file = args.trim();
      const lines = [
        `Pair Programmer coverage - ${store.enabled ? "on" : "off"}`,
      ];
      if (file === "") {
        lines.push(...coverageLines(".", sessionSetup));
        const directories = new Set([
          ...shared.roots,
          ...checkouts.keys(),
          ...missingConfigurations,
        ]);
        for (const directory of directories)
          lines.push("", ...(await directoryCoverage(directory)));
      } else {
        lines.push(...(await fileCoverage(path.resolve(ctx.cwd, file))));
      }
      await reportView.open(ctx, lines);
    },
  });

  pi.registerCommand("pair-stats", {
    description:
      "Show on-demand Pair Programmer activity, findings and extension usage",
    handler: (_args, ctx) => {
      checkReset?.();
      return reportView.open(
        ctx,
        statsLines(accounting.stats.snapshot(), store),
      );
    },
  });
}
