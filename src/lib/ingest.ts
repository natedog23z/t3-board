import { createHash } from "node:crypto";
import { BoardError, type Board, type MessageView } from "@vercel/board";
import { missionPatch, publicMissionEvent } from "./mission";
import { isBridgeable, publicSwarmPilotEvent, shouldBridgeCheckpoint, SWARM_PILOT_WORKFLOW, swarmPilotPatch } from "./swarm-pilot";
import { cleanCharter, readCharter, SwarmAccessError, swarmPodWrite, type SwarmCharter, type SwarmPodWrite } from "./swarm-group";
import { getWriter } from "./board";
import { channelForProject, defaultChannel, projectMap, sanitizeChannel } from "./config";
import {
  dataString,
  InvalidRelayEvent,
  META_EVENT_TYPES,
  normalizeData,
  parseRelayEvent,
  type RelayEvent,
  type RelayEventData,
} from "./relay-types";
import {
  decodeExec,
  decodeStages,
  detectPipeline,
  encodeExec,
  encodeStages,
  endedStatus,
  extractLinks,
  isPreflightCheck,
  isTerminal,
  normalizeStatus,
  observationForEvent,
  outcomeOk,
  progressFromSteps,
  STAGE_LABELS,
  stageForStep,
  swarmRound,
  type EpicStatus,
  type Pipeline,
  type RuntimeKind,
  type WorkflowStepSnapshot,
} from "./steps";

export type IngestStatus = "created" | "appended" | "duplicate" | "ignored" | "invalid";

export interface IngestResult {
  eventId?: string;
  type?: string;
  status: IngestStatus;
  channel?: string;
  rootKey?: string;
  rootId?: string;
  messageId?: string;
  reason?: string;
}

export const EVENT_FENCE = "t3-event";
export const ROOT_FENCE = "t3-root";
export const CHARTER_FENCE = "t3-charter";
/** Vercel Board rejects message text longer than this (HTTP 502 "ingest failed"). */
export const MAX_MESSAGE_CHARS = 10_000;

/* ------------------------------------------------------------------------------------------ */
/* Keys, labels, and text                                                                     */
/* ------------------------------------------------------------------------------------------ */

/** An idempotency key: `<prefix>-<id>`, hashed when the id is long or has unusual characters. */
export function idempotencyKey(prefix: "wf" | "th" | "evt" | "grp", id: string): string {
  const clean = /^[A-Za-z0-9_.:-]{1,100}$/.test(id) ? id : createHash("sha256").update(id).digest("hex").slice(0, 40);
  return `${prefix}-${clean}`;
}

/** A LabelValue: no control characters, at most 256 chars. Returns undefined when empty. */
export function labelValue(value: unknown, max = 256): string | undefined {
  if (value === undefined || value === null) return undefined;
  const s = String(value).replace(/\p{Cc}+/gu, " ").replace(/\s+/g, " ").trim();
  if (s === "") return undefined;
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

/** A URL label: kept only if it fits whole (a truncated URL is worse than none). */
function urlLabel(value: string | undefined): string | undefined {
  if (!value || value.length > 256 || /\p{Cc}/u.test(value)) return undefined;
  return value;
}

/**
 * Compact JSON safe to put inside a ``` fence: backticks are escaped as ` (still valid
 * JSON), and compact JSON never contains a raw newline, so the fence can't be closed early.
 */
export function fencedJson(fence: string, value: unknown): string {
  const json = JSON.stringify(value).replace(/`/g, "\\u0060");
  return `\`\`\`${fence}\n${json}\n\`\`\``;
}

const FENCE_RE = (fence: string) => new RegExp("```" + fence + "\\n([\\s\\S]*?)\\n```", "g");

/**
 * The trailing structured block a message carries (pretty-printed legacy or compact JSON), or null.
 * Scanning to the last valid block prevents prose/summaries that quote an example fence from
 * shadowing the authoritative block appended at the end of rootText / eventMarkdown.
 */
export function parseFence(text: string, fence: string = EVENT_FENCE): Record<string, unknown> | null {
  const re = FENCE_RE(fence);
  let last: Record<string, unknown> | null = null;
  for (let match = re.exec(text); match; match = re.exec(text)) {
    try {
      const value: unknown = JSON.parse(match[1]!);
      if (value && typeof value === "object" && !Array.isArray(value)) {
        last = value as Record<string, unknown>;
      }
    } catch {
      // Ignore malformed quoted examples earlier in the text.
    }
  }
  return last;
}

function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

/**
 * Whether a message's ```t3-event block records this eventId. Parses the block (legacy
 * pretty-printed and compact roots alike); falls back to a literal match on both spellings.
 */
export function messageHasEvent(text: string, eventId: string): boolean {
  const block = parseFence(text, EVENT_FENCE);
  if (block) {
    if (block.eventId === eventId) return true;
    return typeof block.eventIdSha256 === "string" && block.eventIdSha256 === sha256(eventId);
  }
  const id = JSON.stringify(eventId);
  return text.includes(`"eventId": ${id}`) || text.includes(`"eventId":${id}`);
}

/** Cuts text to at most `max` chars (ellipsis included) without splitting a surrogate pair. */
function cut(text: string, max: number): string {
  if (text.length <= max) return text;
  if (max <= 0) return "";
  let end = max - 1;
  const unit = text.charCodeAt(end - 1);
  if (unit >= 0xd800 && unit <= 0xdbff) end -= 1;
  return `${text.slice(0, end)}…`;
}

function short(text: string | undefined, max: number): string | undefined {
  if (!text || max <= 0) return undefined;
  return cut(text, max);
}

/** Inline-code-safe text (no backticks, single line). */
function code(text: string): string {
  return `\`${text.replace(/`/g, "'").replace(/\s+/g, " ").slice(0, 120)}\``;
}

const TYPE_TITLES: Record<string, string> = {
  "workflow.run_started": "Workflow started",
  "workflow.run_paused": "Workflow paused",
  "workflow.run_resumed": "Workflow resumed",
  "workflow.needs_input": "Needs input",
  "workflow.run_ended": "Workflow ended",
  "workflow.state_synced": "Workflow synced",
  "thread.run_settled": "Step settled",
  "thread.needs_input": "Thread needs input",
  "pr.watch_wake": "PR update",
  "relay.stall": "Stalled",
  "relay.gap": "Relay gap",
  "swarm.board_message": "Swarm board",
};

function titleFromData(d: RelayEventData): string | undefined {
  return dataString(d, "title") ?? dataString(d, "runTitle");
}

function pipelineOf(d: RelayEventData, current: Record<string, string> = {}, steps?: readonly { name?: unknown }[] | null): Pipeline {
  return detectPipeline({
    workflow: dataString(d, "workflow") ?? current.workflow,
    title: titleFromData(d) ?? current.title,
    steps: steps ?? (Array.isArray(d.steps) ? (d.steps as { name?: unknown }[]) : null),
    step: dataString(d, "step") ?? dataString(d, "phase"),
    stages: current.stages,
    stage: current.stage,
  });
}

function parseStepsSnapshot(d: RelayEventData): WorkflowStepSnapshot[] | null {
  if (!Array.isArray(d.steps)) return null;
  const out: WorkflowStepSnapshot[] = [];
  for (const item of d.steps) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const rec = item as Record<string, unknown>;
    if (typeof rec.name !== "string" || typeof rec.status !== "string") continue;
    out.push({
      name: rec.name,
      status: rec.status,
      ...(typeof rec.kind === "string" ? { kind: rec.kind } : {}),
      ...(typeof rec.startedAt === "string" ? { startedAt: rec.startedAt } : {}),
      ...(typeof rec.endedAt === "string" ? { endedAt: rec.endedAt } : {}),
    });
  }
  return out.length > 0 ? out : null;
}

function channelFromData(d: RelayEventData, options: IngestOptions): string {
  const projectId = dataString(d, "projectId");
  if (options.channelFor) return options.channelFor(projectId);
  // Mission and Pilot SWARM syncs include the validated repo even when the host project is new.
  if (
    projectId &&
    ((d.workflow !== "run-mission" && d.workflow !== SWARM_PILOT_WORKFLOW) || Object.hasOwn(projectMap(), projectId.trim()))
  ) {
    return channelForProject(projectId);
  }
  const repo = dataString(d, "repo");
  if (repo) {
    const repoName = repo.includes("/") ? repo.split("/").pop() : repo;
    const clean = sanitizeChannel(repoName);
    if (clean) return clean;
  }
  return channelForProject(undefined);
}

export function eventTitle(type: string): string {
  return TYPE_TITLES[type] ?? type;
}

/* ------------------------------------------------------------------------------------------ */
/* Event markdown, bounded to Vercel Board's message cap                                        */
/* ------------------------------------------------------------------------------------------ */

const ACTIVE_STEP_RE = /^(running|waiting|working|starting|queued|preparing|in_progress)$/i;
/** Step fields the board reads back (detail view + progress); anything else is dropped when slimming. */
const STEP_FIELDS = ["name", "status", "kind", "model", "provider", "where", "whereKind", "sandboxId", "startedAt", "endedAt"] as const;
/** Identifiers, status and links kept by the minimal fallback block. */
const ESSENTIAL_KEYS = [
  "workflowRunId",
  "parentWorkflowRunId",
  "threadId",
  "parentThreadId",
  "projectId",
  "repo",
  "workflow",
  "title",
  "runTitle",
  "step",
  "phase",
  "outcome",
  "workflowStatus",
  "goalStage", "goalStages", "criteriaTotal", "criteriaPassed", "goalVerified",
  "status",
  "merged",
  "headSha",
  "mergeSha",
  "publishedSha",
  "prUrl",
  "prNumber",
  "previewUrl",
  "compareUrl",
  "stallKind",
  "model",
  "where",
  "whereKind",
  "sandboxId",
] as const;

/** A meaningful step: an agent step or one that maps to a stage. Everything else is noise. */
function isMeaningfulStep(step: unknown, pipeline: Pipeline): boolean {
  if (!step || typeof step !== "object" || Array.isArray(step)) return false;
  const rec = step as Record<string, unknown>;
  if (typeof rec.name !== "string") return false;
  if (/^(snapshot\/|@pool:)/i.test(rec.name)) return false;
  return rec.kind === "agent" || stageForStep(rec.name, pipeline) !== null;
}

function slimStep(step: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const key of STEP_FIELDS) {
    const v = step[key];
    if (typeof v === "string") out[key] = cut(v, 200);
    else if (v !== undefined && v !== null && typeof v !== "object") out[key] = v;
  }
  return out;
}

/** Recursively caps strings and arrays (never touches `steps`, handled separately). */
function capValue(value: unknown, strMax: number, arrMax: number, depth = 0): unknown {
  if (typeof value === "string") return cut(value, strMax);
  if (value === null || typeof value !== "object") return value;
  if (depth > 6) return null;
  if (Array.isArray(value)) {
    const kept = value.slice(0, arrMax).map((v) => capValue(v, strMax, arrMax, depth + 1));
    return kept;
  }
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) out[k] = capValue(v, strMax, arrMax, depth + 1);
  return out;
}

interface ProseTier {
  body: number;
  reason: number;
  /** Max length of any string inside `data` (Infinity: untouched). */
  str: number;
  /** Max items of any non-steps array inside `data`. */
  arr: number;
  /** Fewest steps the pruned mode may keep at this tier before trimming prose further. */
  minSteps: number;
}

const PROSE_TIERS: ProseTier[] = [
  { body: 4000, reason: 1000, str: Infinity, arr: Infinity, minSteps: 3 },
  { body: 1500, reason: 500, str: 1500, arr: 50, minSteps: 3 },
  { body: 400, reason: 200, str: 300, arr: 10, minSteps: 0 },
];

type StepsMode = { kind: "all" } | { kind: "meaningful" } | { kind: "pruned"; keep: number };

interface StepsPlan {
  total: number;
  meaningful: Record<string, unknown>[];
  /** Indices into `meaningful`, highest priority first: active steps, then most recent. */
  priority: number[];
}

function planSteps(d: RelayEventData, pipeline: Pipeline): StepsPlan | null {
  if (!Array.isArray(d.steps)) return null;
  const meaningful = d.steps.filter((s) => isMeaningfulStep(s, pipeline)) as Record<string, unknown>[];
  const idx = meaningful.map((_, i) => i).reverse();
  const isActive = (i: number) => typeof meaningful[i]!.status === "string" && ACTIVE_STEP_RE.test((meaningful[i]!.status as string).trim());
  const priority = [...idx.filter(isActive), ...idx.filter((i) => !isActive(i))];
  return { total: d.steps.length, meaningful, priority };
}

function embedData(d: RelayEventData, plan: StepsPlan | null, mode: StepsMode, tier: ProseTier): Record<string, unknown> {
  const { steps: _steps, ...rest } = d;
  void _steps;
  const base =
    tier.str === Infinity && tier.arr === Infinity ? { ...rest } : (capValue(rest, tier.str, tier.arr) as Record<string, unknown>);
  if (!plan) return mode.kind === "all" && d.steps !== undefined ? { ...base, steps: d.steps } : base;
  if (mode.kind === "all") return { ...base, steps: d.steps };
  let steps: Record<string, unknown>[];
  if (mode.kind === "meaningful") {
    steps = plan.meaningful;
  } else {
    const keep = new Set(plan.priority.slice(0, mode.keep));
    steps = plan.meaningful.filter((_, i) => keep.has(i)).map(slimStep);
  }
  const omitted = plan.total - steps.length;
  // stepsOmitted: every step left out (noise included); stepsPruned: meaningful ones cut for size.
  const pruned = plan.meaningful.length - steps.length;
  return {
    ...base,
    steps,
    ...(omitted > 0 ? { stepsOmitted: omitted, stepsTotal: plan.total } : {}),
    ...(pruned > 0 ? { stepsPruned: pruned } : {}),
  };
}

function headLine(event: RelayEvent): string {
  const d = event.data;
  const step = dataString(d, "step") ?? dataString(d, "phase");
  const outcome = dataString(d, "outcome");
  const ok = outcomeOk(outcome);
  const head = [`**${cut(eventTitle(event.type).replace(/\s+/g, " "), 120)}**`];
  if (step) head.push(code(step));
  if (outcome) {
    const o = cut(outcome.replace(/\s+/g, " "), 120);
    head.push(ok === true ? `✅ ${o}` : ok === false ? `❌ ${o}` : o);
  }
  if (event.type === "workflow.run_ended" && d.workflow !== "run-mission") head.push(`→ ${endedStatus(d)}`);
  return head.join(" · ");
}

function renderEvent(event: RelayEvent, tier: ProseTier, data: Record<string, unknown>): string {
  const d = event.data;
  const lines = [headLine(event)];

  const body = short(dataString(d, "summary") ?? dataString(d, "message"), tier.body);
  if (body) lines.push("", body);
  const reason = short(dataString(d, "reason"), tier.reason);
  if (reason) lines.push("", `> ${reason.replace(/\n/g, "\n> ")}`);
  if (event.type === "relay.stall" && dataString(d, "stallKind")) lines.push("", `Stall: ${code(dataString(d, "stallKind")!)}`);

  const links = extractLinks(d);
  const refs: string[] = [];
  if (links.pr && links.pr.length <= 512) refs.push(`[PR${links.prNumber ? ` #${links.prNumber}` : ""}](${links.pr})`);
  if (links.preview && links.preview.length <= 512) refs.push(`[Preview](${links.preview})`);
  if (links.compare && links.compare.length <= 512) refs.push(`[Compare](${links.compare})`);
  if (links.mergeSha) refs.push(`merged ${code(links.mergeSha.slice(0, 12))}`);
  else if (links.publishedSha) refs.push(`published ${code(links.publishedSha.slice(0, 12))}`);
  else if (links.sha) refs.push(`head ${code(links.sha.slice(0, 12))}`);
  if (refs.length) lines.push("", refs.join(" · "));

  lines.push(
    "",
    fencedJson(EVENT_FENCE, {
      eventId: event.eventId,
      type: event.type,
      timestamp: event.timestamp,
      machine: event.machine,
      data,
    }),
  );
  return lines.join("\n");
}

function normalizeTimestamp(ts: string): string {
  if (ts.length <= 64) return ts;
  const ms = Date.parse(ts);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : cut(ts, 64);
}

function minimalEvent(event: RelayEvent, budget: number): string {
  const d = event.data;
  const ts = normalizeTimestamp(event.timestamp);
  const picked: Record<string, unknown> = {};
  for (const key of ESSENTIAL_KEYS) {
    const v = d[key];
    if (typeof v === "string") picked[key] = cut(v, 200);
    else if (typeof v === "number" || typeof v === "boolean") picked[key] = v;
  }
  if (Array.isArray(d.steps)) picked.stepsOmitted = d.steps.length;
  picked.truncated = true;
  const note = `_Event trimmed to fit the board's ${MAX_MESSAGE_CHARS.toLocaleString("en-US")}-character limit._`;
  const text = [headLine(event), "", note, "", fencedJson(EVENT_FENCE, { eventId: event.eventId, type: event.type, timestamp: ts, machine: event.machine, data: picked })].join("\n");
  if (text.length <= budget) return text;
  // Last resort (absurdly long or heavily escaped ids/type/machine/timestamp): enforce exact serialized budget.
  const makeUltra = (hashId: boolean) => {
    const ultra: Record<string, unknown> = {
      ...(hashId ? { eventIdSha256: sha256(event.eventId) } : { eventId: event.eventId }),
      type: cut(event.type, 120),
      timestamp: ts,
      machine: cut(event.machine, 120),
      data: { truncated: true },
    };
    return [`**${cut(eventTitle(event.type), 120)}**`, "", fencedJson(EVENT_FENCE, ultra)].join("\n");
  };
  if (event.eventId.length <= 512) {
    const withId = makeUltra(false);
    if (withId.length <= budget) return withId;
  }
  const hashed = makeUltra(true);
  if (hashed.length <= budget) return hashed;
  return fencedJson(EVENT_FENCE, { eventIdSha256: sha256(event.eventId), type: cut(event.type, 64), timestamp: ts, data: { truncated: true } });
}

/**
 * Human-readable markdown for one event, followed by its structured ```t3-event block, never
 * longer than `budget` characters. Degrades in order: compact JSON as-is → noise steps
 * (`snapshot/*`, `@pool:*`, infra) dropped → meaningful steps pruned (active and most recent
 * kept, `stepsOmitted` recorded) → prose trimmed → a minimal block of identifiers. The JSON is
 * always re-serialized from a smaller value, never sliced, so the fence always parses.
 */
export function eventMarkdown(event: RelayEvent, budget: number = MAX_MESSAGE_CHARS): string {
  const d = event.data;
  const plan = planSteps(d, pipelineOf(d));
  for (const tier of PROSE_TIERS) {
    const attempt = (mode: StepsMode) => renderEvent(event, tier, embedData(d, plan, mode, tier));
    let text = attempt({ kind: "all" });
    if (text.length <= budget) return text;
    if (!plan) continue;
    text = attempt({ kind: "meaningful" });
    if (text.length <= budget) return text;
    // Largest number of steps that fits (more steps → longer text, so binary search works).
    let lo = 0;
    let hi = plan.meaningful.length;
    let bestKeep = -1;
    let best = "";
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      const t = attempt({ kind: "pruned", keep: mid });
      if (t.length <= budget) {
        bestKeep = mid;
        best = t;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    if (bestKeep >= Math.min(tier.minSteps, plan.meaningful.length)) return best;
  }
  return minimalEvent(event, budget);
}

/* ------------------------------------------------------------------------------------------ */
/* Grouping                                                                                    */
/* ------------------------------------------------------------------------------------------ */

export interface Grouping {
  kind: "epic" | "thread";
  rootKey: string;
  groupId: string;
  channel: string;
}

export interface IngestOptions {
  /** Overrides the projectId → channel mapping (T3_BOARD_PROJECT_MAP by default). */
  channelFor?: (projectId: string | undefined) => string;
  /** The teammate whose T3_SWARM_TEAM_TOKENS secret signed the delivery. Grouped swarm writes need one. */
  ownerHandle?: string;
}

export function groupingFor(event: RelayEvent, options: IngestOptions = {}): Grouping | null {
  const d = event.data;
  const channel = channelFromData(d, options);
  const wf = dataString(d, "workflowRunId");
  if (wf) return { kind: "epic", rootKey: idempotencyKey("wf", wf), groupId: wf, channel };
  const th = dataString(d, "parentThreadId") ?? dataString(d, "threadId");
  if (th) return { kind: "thread", rootKey: idempotencyKey("th", th), groupId: th, channel };
  return null;
}

/* ------------------------------------------------------------------------------------------ */
/* Root label patch                                                                            */
/* ------------------------------------------------------------------------------------------ */

const PAUSE_TYPES = new Set(["workflow.run_paused", "workflow.needs_input", "relay.stall", "thread.needs_input"]);

function blockerFor(event: RelayEvent): string {
  const d = event.data;
  return (
    labelValue(dataString(d, "reason")) ??
    labelValue(dataString(d, "message")) ??
    labelValue(dataString(d, "summary")) ??
    (dataString(d, "stallKind") ? `stalled: ${dataString(d, "stallKind")}` : undefined) ??
    eventTitle(event.type)
  );
}

export interface RootPatch {
  set: Record<string, string>;
  unset: string[];
}

function statusFromWorkflowSync(d: RelayEventData): EpicStatus | undefined {
  const wfStatus = dataString(d, "workflowStatus")?.toLowerCase();
  if (!wfStatus) return undefined;
  if (wfStatus === "running" || wfStatus === "waiting") return "running";
  if (wfStatus === "paused") return "paused";
  if (["completed", "stopped", "cancelled", "canceled", "failed", "error"].includes(wfStatus)) {
    return endedStatus({ outcome: dataString(d, "outcome") ?? wfStatus, merged: d.merged, mergeSha: d.mergeSha });
  }
  return undefined;
}

/** A terminal status more specific than the generic `completed` fallback may replace it. */
function upgradesCompleted(currentStatus: EpicStatus | undefined, next: EpicStatus | undefined): boolean {
  return currentStatus === "completed" && next === "merged";
}

/**
 * How one event changes a root's labels, given the labels it has now. Out-of-order safe:
 * `updated` holds the newest event timestamp seen, and status/step only move for events at or
 * after it. Terminal statuses (merged/completed/stopped/cancelled) are never reverted on
 * epics except for authoritative v2 verification or refinement of generic completion.
 *
 * Always computed from the complete incoming event (before its stored markdown is compacted).
 * `replay`: the event's reply already landed on an earlier delivery, so this only repairs
 * labels — incremental round counts are never bumped again.
 */
export function rootPatch(
  current: Record<string, string>,
  event: RelayEvent,
  kind: "epic" | "thread",
  context?: { rootChannel?: string; targetChannel?: string; replay?: boolean },
): RootPatch {
  if (kind === "epic" && (current.workflow === "run-mission" || event.data.workflow === "run-mission")) {
    const patch = missionPatch(current, event);
    if (context?.targetChannel && context.targetChannel !== context.rootChannel && context.targetChannel !== defaultChannel() && !current.chan) {
      patch.set.chan = context.targetChannel;
    }
    return patch;
  }
  if (kind === "epic" && (current.workflow === SWARM_PILOT_WORKFLOW || event.data.workflow === SWARM_PILOT_WORKFLOW)) {
    const patch = swarmPilotPatch(current, event);
    if (context?.targetChannel && context.targetChannel !== context.rootChannel && context.targetChannel !== defaultChannel() && !current.chan) {
      patch.set.chan = context.targetChannel;
    }
    return patch;
  }
  const set: Record<string, string> = {};
  const unset: string[] = [];
  const d = event.data;
  const ts = event.timestamp;
  const isNewer = !current.updated || Date.parse(ts) >= Date.parse(current.updated);
  if (isNewer) set.updated = ts;

  const currentStatus = current.status ? normalizeStatus(current.status) : undefined;
  let status: EpicStatus | undefined;

  if (kind === "epic") {
    const locked = isTerminal(currentStatus);
    if (event.type === "workflow.run_ended") {
      const ended = endedStatus(d);
      if (!locked || upgradesCompleted(currentStatus, ended)) status = ended;
    } else if (event.type === "workflow.state_synced") {
      const synced = statusFromWorkflowSync(d);
      if (synced) {
        if (!locked && (isNewer || isTerminal(synced))) status = synced;
        else if (upgradesCompleted(currentStatus, synced)) status = synced;
      }
    } else if (!locked && isNewer) {
      if (PAUSE_TYPES.has(event.type)) status = "paused";
      else if (["workflow.run_resumed", "workflow.run_started", "thread.run_settled", "pr.watch_wake"].includes(event.type)) status = "running";
    }
  } else if (isNewer) {
    const ok = outcomeOk(dataString(d, "outcome"));
    if (PAUSE_TYPES.has(event.type)) status = "paused";
    else if (event.type === "thread.run_settled") status = ok === false ? "stopped" : ok === true ? "completed" : "running";
    else if (event.type !== "relay.gap") status = "running";
  }

  // A bare end event can race the enriched snapshot. Never ship a known v2 run
  // until Relay confirms the exact candidate and its acceptance evidence.
  const terminalEvent = kind === "epic" && (event.type === "workflow.run_ended" ||
    (event.type === "workflow.state_synced" && d.workflowStatus === "completed"));
  const progress = [d.goalStage, d.goalStages, d.criteriaPassed, d.criteriaTotal];
  if (kind === "epic" && progress.every((n) => typeof n === "number" && Number.isSafeInteger(n) && n >= 0) &&
      (isNewer || !current.goal) && (!isTerminal(currentStatus) || terminalEvent)) {
    set.goal = `Stage ${d.goalStage}/${d.goalStages} · ${d.criteriaPassed}/${d.criteriaTotal} criteria verified`;
  }
  const pending = "Awaiting verified completion";
  if (terminalEvent && (current.goal || set.goal || typeof d.goalVerified === "boolean")) {
    if (d.goalVerified === false && currentStatus !== "cancelled") status = "stopped";
    else if (d.goalVerified === true && d.outcome === "landed" &&
      (!isTerminal(currentStatus) || currentStatus === "completed" || current.blocker === pending)) status = "merged";
    else if (d.goalVerified !== true && (status === "completed" || status === "merged")) status = "paused";
  }
  if (status && status !== currentStatus) set.status = status;
  if (status === "paused") set.blocker = terminalEvent ? pending : blockerFor(event);
  else if (status === "stopped" || status === "cancelled") {
    const reason = d.goalVerified === false ? pending : labelValue(dataString(d, "reason"));
    if (reason) set.blocker = reason;
    else if (current.blocker) unset.push("blocker");
  } else if (status && current.blocker) unset.push("blocker");

  // Step progress: if the event carries T3's authoritative `steps` list, compute directly from it;
  // otherwise fold individual step observations incrementally.
  const stepsSnapshot = parseStepsSnapshot(d);
  const pipeline = pipelineOf(d, current, stepsSnapshot);
  const snapProgress = stepsSnapshot ? progressFromSteps(stepsSnapshot, pipeline) : null;
  if (snapProgress) {
    const encoded = encodeStages(snapProgress.rounds);
    if ((isNewer || !current.stages) && encoded && encoded !== current.stages) set.stages = encoded;
    if (isNewer || !current.stage) {
      if (snapProgress.step) set.step = labelValue(snapProgress.step, 64)!;
      if (snapProgress.stage) {
        const okSuffix = snapProgress.stepOk === true ? ":1" : snapProgress.stepOk === false ? ":0" : "";
        set.stage = `${snapProgress.stage}${okSuffix}`;
      }
    }
  } else {
    const stepField = dataString(d, "step") ?? dataString(d, "phase");
    const rounds = decodeStages(current.stages);
    const waveStarted = ["build", "verify", "qa", "publish"].some((s) => (rounds[s as keyof typeof rounds] ?? 0) > 0);
    const preflight = pipeline === "swarm" && !!stepField && isPreflightCheck(stepField) && !waveStarted;
    const obs = preflight ? null : observationForEvent(event, pipeline);
    if (obs) {
      if (pipeline === "swarm") {
        // Parallel slices are one round; only repair attempts / re-verify / QA rounds count.
        const round = stepField && stageForStep(stepField, "swarm") === obs.stage ? swarmRound(stepField) : 1;
        rounds[obs.stage] = Math.max(rounds[obs.stage] ?? 0, round);
      } else if (event.type === "thread.run_settled" && !context?.replay) {
        rounds[obs.stage] = (rounds[obs.stage] ?? 0) + 1;
      } else {
        rounds[obs.stage] = Math.max(rounds[obs.stage] ?? 0, 1);
      }
      const encoded = encodeStages(rounds);
      if (encoded !== current.stages) set.stages = encoded;
      if (isNewer) {
        const stepName =
          labelValue(dataString(d, "step") ?? dataString(d, "phase"), 64) ??
          (obs.stage === "ci" ? "pr-watch" : STAGE_LABELS[obs.stage].toLowerCase());
        set.step = stepName;
        const okSuffix = obs.ok === true ? ":1" : obs.ok === false ? ":0" : "";
        set.stage = `${obs.stage}${okSuffix}`;
      }
    }
  }

  // Model + runtime location packed into one `exec` label ("<model>|<where>|<whereKind>").
  const prevExec = decodeExec(current.exec);
  const nextModel = labelValue(dataString(d, "model"), 64);
  const nextWhere = labelValue(dataString(d, "where"), 64);
  const rawKind = dataString(d, "whereKind");
  const nextKind: RuntimeKind | undefined =
    rawKind === "cloud" || rawKind === "remote" || rawKind === "local" ? rawKind : undefined;
  const mergedExec = encodeExec({
    model: nextModel && (isNewer || !prevExec.model) ? nextModel : prevExec.model,
    where: nextWhere && (isNewer || !prevExec.where) ? nextWhere : prevExec.where,
    whereKind: nextKind && (isNewer || !prevExec.whereKind) ? nextKind : prevExec.whereKind,
  });
  if (mergedExec && mergedExec !== current.exec) set.exec = mergedExec;

  // Links: newer events win; older ones only fill gaps.
  // Keep root labels well under Vercel Board's 16-label limit: prNumber is parsed from `pr`,
  // and `project`/`machine`/`src`/`parentrun` live in the root markdown & t3-event blocks.
  const links = extractLinks(d);
  const fill = (key: string, value: string | undefined) => {
    if (value && (isNewer || !current[key]) && current[key] !== value) set[key] = value;
  };
  fill("pr", urlLabel(links.pr));
  fill("preview", urlLabel(links.preview));
  fill("sha", links.sha);

  // Descriptive labels: run_started / state_synced are authoritative; anything else fills gaps.
  const describe = (key: string, value: string | undefined) => {
    const authoritative = event.type === "workflow.run_started" || event.type === "workflow.state_synced";
    if (value && (authoritative || !current[key]) && current[key] !== value) set[key] = value;
  };
  describe("title", labelValue(titleFromData(d), 200));
  describe("workflow", sanitizeChannel(dataString(d, "workflow")) ?? undefined);
  const startedAt = dataString(d, "startedAt");
  void startedAt;

  // Re-home a thread that originally landed in the default channel once a later event learns
  // its real project/repo channel (board channels themselves are immutable after post).
  const targetChannel = context?.targetChannel;
  const rootChannel = context?.rootChannel;
  if (
    targetChannel &&
    targetChannel !== defaultChannel() &&
    rootChannel &&
    targetChannel !== rootChannel &&
    current.chan !== targetChannel
  ) {
    set.chan = targetChannel;
  }

  // Prune legacy redundant labels so existing roots stay strictly <= 15 (under Vercel Board's 16-label cap).
  for (const legacy of ["prnum", "project", "machine", "src", "parentrun", "stepok", "started"]) {
    if (current[legacy] !== undefined) unset.push(legacy);
  }

  // Drop optional progress first on unusually full roots.
  const keys = new Set([...Object.keys(current), ...Object.keys(set)]);
  for (const key of unset) keys.delete(key);
  if (keys.size > 15 && keys.has("goal")) unset.push("goal");
  for (const key of unset) delete set[key];
  // No-op writes (e.g. a replayed delivery re-deriving the same blocker) are dropped.
  for (const [key, value] of Object.entries(set)) if (current[key] === value) delete set[key];
  return { set, unset: [...new Set(unset)].filter((k) => current[k] !== undefined) };
}

/* ------------------------------------------------------------------------------------------ */
/* Board writes                                                                                */
/* ------------------------------------------------------------------------------------------ */

function isNotFound(error: unknown): boolean {
  return error instanceof BoardError && (error.code === "post_not_found" || error.status === 404);
}

export async function findPosted(writer: Board, key: string): Promise<MessageView | null> {
  try {
    return await writer.posted(key);
  } catch (error) {
    if (isNotFound(error)) return null;
    throw error;
  }
}

/** The root's labels as they are now (posted() may answer the message as it was posted). */
async function freshLabels(writer: Board, root: MessageView): Promise<Record<string, string>> {
  try {
    const view = await writer.thread(root.id, { limit: 1 });
    return { ...view.message.labels };
  } catch {
    return { ...root.labels };
  }
}

/** The root's text, never longer than MAX_MESSAGE_CHARS (the embedded event gets what's left). */
export function rootText(event: RelayEvent, group: Grouping, embedEvent: boolean): string {
  const d = event.data;
  const rawTitle =
    titleFromData(d) ??
    (group.kind === "epic" ? `Workflow ${dataString(d, "workflow") ?? "run"}` : `Thread ${group.groupId.slice(0, 12)}`);
  const title = cut(rawTitle.replace(/\s+/g, " ").trim(), 300);
  const meta: string[] = [];
  if (group.kind === "epic") {
    if (dataString(d, "workflow")) meta.push(`workflow ${code(cut(dataString(d, "workflow")!, 128))}`);
    meta.push(`run ${code(cut(group.groupId, 128))}`);
  } else {
    meta.push(`thread ${code(cut(group.groupId, 128))}`);
  }
  if (dataString(d, "projectId")) meta.push(`project ${code(cut(dataString(d, "projectId")!, 128))}`);
  meta.push(`via ${code(cut(event.machine, 128))}`);
  const header = `### ${title}\n\n${meta.join(" · ")}`;
  if (embedEvent) return `${header}\n\n${eventMarkdown(event, MAX_MESSAGE_CHARS - header.length - 2)}`;
  const full = `${header}\n\n${fencedJson(ROOT_FENCE, {
    kind: group.kind,
    groupId: cut(group.groupId, 1000),
    projectId: short(dataString(d, "projectId"), 500) ?? null,
    workflow: short(dataString(d, "workflow"), 500) ?? null,
    ...(dataString(d, "ownerHandle") ? { ownerHandle: dataString(d, "ownerHandle") } : {}),
    createdBy: cut(event.eventId, 1000),
  })}`;
  if (full.length <= MAX_MESSAGE_CHARS) return full;
  // Heavily escaped IDs (e.g. backticks/quotes) can expand 6x in JSON: hash oversized fields to guarantee <= budget.
  const compact = `${header}\n\n${fencedJson(ROOT_FENCE, {
    kind: group.kind,
    ...(group.groupId.length <= 256 ? { groupId: group.groupId } : { groupIdSha256: sha256(group.groupId) }),
    projectId: short(dataString(d, "projectId"), 128) ?? null,
    workflow: short(dataString(d, "workflow"), 128) ?? null,
    ...(event.eventId.length <= 256 ? { createdBy: event.eventId } : { createdBySha256: sha256(event.eventId) }),
  })}`;
  if (compact.length <= MAX_MESSAGE_CHARS) return compact;
  return `${header}\n\n${fencedJson(ROOT_FENCE, {
    kind: group.kind,
    groupIdSha256: sha256(group.groupId),
    createdBySha256: sha256(event.eventId),
  })}`;
}

/* ------------------------------------------------------------------------------------------ */
/* Swarm groups (federated Pilot SWARM pods)                                                   */
/* ------------------------------------------------------------------------------------------ */

export interface SwarmGroupThread {
  rootId: string;
  charter: SwarmCharter;
}

/** Group threads already resolved while handling one delivery. A charter never changes. */
type GroupCache = Map<string, SwarmGroupThread>;

function groupThread(root: MessageView | null, group: string): SwarmGroupThread | null {
  const charter = root && !root.re ? readCharter(parseFence(root.text, CHARTER_FENCE), group) : null;
  return charter && { rootId: root!.id, charter };
}

/** The `swarm-group:<leadId>` feed thread, or null before its Lead has posted the charter. */
export async function findSwarmGroup(writer: Board, group: string): Promise<SwarmGroupThread | null> {
  return groupThread(await findPosted(writer, idempotencyKey("grp", group)), group);
}

function assertLead({ charter }: SwarmGroupThread, pod: SwarmPodWrite): void {
  if (pod.lead && charter.leadHandle !== pod.ownerHandle) {
    throw new SwarmAccessError(403, `${pod.ownerHandle} does not lead swarm group ${pod.group}`);
  }
}

/** Refuses a batch naming someone else's pod before any of it is written. */
async function preflightBatch(writer: Board, children: unknown[], options: IngestOptions, cache: GroupCache): Promise<void> {
  const uncharted = new Set<string>();
  for (const child of children) {
    if (!child || typeof child !== "object") continue;
    const pod = swarmPodWrite(normalizeData((child as { data?: unknown }).data), options.ownerHandle);
    if (!pod || uncharted.has(pod.group)) continue;
    const thread = cache.get(pod.group) ?? (await findSwarmGroup(writer, pod.group));
    if (!thread) {
      uncharted.add(pod.group);
      continue;
    }
    assertLead(thread, pod);
    cache.set(pod.group, thread);
  }
}

/** The Board thread a pod root names must be this group's: `fix-brock` is a Guest of `fix` or a Lead, never both. */
function assertRootGroup(root: MessageView | null, group: string | undefined): void {
  const owner = root?.labels.sg;
  if (owner && owner !== group) throw new SwarmAccessError(403, `this pod belongs to swarm group ${owner}`);
}

/**
 * The group a pod write goes to, once its charter allows it. The Lead's `workflow.run_started`
 * creates the charter thread if there is none; everything after that is read-only here, so
 * replaying the start is harmless and no later event can change the charter.
 */
async function resolveSwarmGroup(
  writer: Board,
  event: RelayEvent,
  pod: SwarmPodWrite,
  pods: Grouping,
  cache: GroupCache,
): Promise<SwarmGroupThread> {
  let thread = cache.get(pod.group) ?? (await findSwarmGroup(writer, pod.group));
  if (!thread) {
    if (!pod.lead) throw new SwarmAccessError(404, "group not found");
    if (event.type !== "workflow.run_started") throw new SwarmAccessError(403, `swarm group ${pod.group} has no charter yet`);
    const { id, ...card } = cleanCharter(event.data.swarmCharter, pod.group);
    assertRootGroup(await findPosted(writer, pods.rootKey), pod.group);
    const charter = { id, leadHandle: pod.ownerHandle, channel: pods.channel, ...card };
    const text = `### Swarm group · ${pod.group}\n\n\`swarm-group:${pod.group}\` · led by \`${pod.ownerHandle}\`\n\n${fencedJson(CHARTER_FENCE, charter)}`;
    if (text.length > MAX_MESSAGE_CHARS) {
      throw new SwarmAccessError(413, `swarmCharter is too long: ${text.length} of ${MAX_MESSAGE_CHARS} characters`);
    }
    // No `sg` label: that one lists pods. Post answers whichever charter landed first.
    const root = await writer.post(pods.channel, {
      text,
      labels: { kind: "swarm-group", group: pod.group },
      id: idempotencyKey("grp", pod.group),
    });
    thread = groupThread(root, pod.group);
    if (!thread) throw new SwarmAccessError(403, `swarm group ID ${pod.group} is not available`);
  }
  assertLead(thread, pod);
  cache.set(pod.group, thread);
  return thread;
}

/** The bridge decision an earlier delivery stored on the pod's own copy of the message. */
function storedBridge(reply: MessageView | null): boolean | undefined {
  const data = reply && parseFence(reply.text, EVENT_FENCE)?.data;
  const bridged = data && typeof data === "object" ? (data as RelayEventData).bridged : undefined;
  return typeof bridged === "boolean" ? bridged : undefined;
}

const withBridged = (event: RelayEvent, bridged: boolean): RelayEvent => ({ ...event, data: { ...event.data, bridged } });

/** Copies a pod's message to its group's feed thread, at most once. Never touches the feed root's labels. */
async function bridgeMessage(writer: Board, thread: SwarmGroupThread, event: RelayEvent): Promise<void> {
  const { bridged: _bridged, ...data } = event.data;
  void _bridged;
  await writer.reply(thread.rootId, { text: eventMarkdown({ ...event, data }), id: idempotencyKey("grp", event.eventId) });
}

const QUIET_WORKFLOWS = new Set(["save-queue"]);
const ALERT_STATUSES = new Set(["paused", "stopped", "failed", "error"]);

async function ingestOne(team: Board, event: RelayEvent, options: IngestOptions, groups: GroupCache): Promise<IngestResult> {
  const base = { eventId: event.eventId, type: event.type };
  if (event.type.startsWith("relay.") && !META_EVENT_TYPES.some((type) => type === event.type)) {
    return { ...base, status: "ignored", reason: "unknown relay event" };
  }

  const wfName = dataString(event.data, "workflow");
  if (wfName && ["mission-control", "mission-wave", "mission-reconcile"].includes(wfName)) {
    return { ...base, status: "ignored", reason: "internal Mission workflow" };
  }
  if (wfName === "run-mission") event = publicMissionEvent(event);
  const pod = swarmPodWrite(event.data, options.ownerHandle);
  if (pod) event = { ...event, data: { ...event.data, ownerHandle: pod.ownerHandle } };
  if (wfName === SWARM_PILOT_WORKFLOW) event = publicSwarmPilotEvent(event);
  const outcome = dataString(event.data, "outcome")?.toLowerCase();
  const wfStatus = dataString(event.data, "workflowStatus")?.toLowerCase();
  if (wfName && QUIET_WORKFLOWS.has(wfName)) {
    const isAlert =
      PAUSE_TYPES.has(event.type) ||
      (outcome !== undefined && ALERT_STATUSES.has(outcome)) ||
      (wfStatus !== undefined && ALERT_STATUSES.has(wfStatus));
    if (!isAlert) {
      return { ...base, status: "ignored", reason: `quiet workflow ${wfName}` };
    }
  }

  const group = groupingFor(event, options);
  if (!group) return { ...base, status: "ignored", reason: "no workflowRunId or threadId to group by" };

  const writer = getWriter(team);
  const evtKey = idempotencyKey("evt", event.eventId);

  let feed: SwarmGroupThread | undefined;
  if (pod) {
    feed = await resolveSwarmGroup(writer, event, pod, group, groups);
    // Every pod of a group lives in the charter's channel, whatever each host's project map says.
    group.channel = feed.charter.channel;
    const { swarmCharter: _charter, ...data } = event.data;
    void _charter;
    event = { ...event, data };
  }
  const bridgeable = feed !== undefined && isBridgeable(event);

  const already = await findPosted(writer, evtKey);
  if (already) {
    // The reply landed on an earlier delivery, but its label write may not have (e.g. the reply
    // succeeded, then label() answered 5xx). Repair the root's labels — terminal status, sha,
    // blocker, step — in replay mode, which never re-increments thread.run_settled rounds.
    const rootId = already.re ?? already.id;
    const rootMsg = already.re ? await findPosted(writer, group.rootKey) : already;
    assertRootGroup(rootMsg, pod?.group);
    let labels: Record<string, string> | undefined;
    if (bridgeable && rootMsg) {
      // The earlier delivery may have failed between the pod's reply and the feed's.
      let bridged = storedBridge(already);
      if (bridged === undefined) {
        labels = await freshLabels(writer, rootMsg);
        bridged = event.data.kind !== "checkpoint" || shouldBridgeCheckpoint(labels, event);
      }
      event = withBridged(event, bridged);
      if (bridged) await bridgeMessage(writer, feed!, event);
    }
    if (rootMsg) await patchRoot(writer, rootMsg, event, group, true, labels);
    return { ...base, status: "duplicate", channel: already.channel, rootKey: group.rootKey, rootId, messageId: already.id };
  }

  let root = await findPosted(writer, group.rootKey);
  assertRootGroup(root, pod?.group);
  const startsRoot = group.kind === "epic" && event.type === "workflow.run_started";

  if (!root) {
    const patch = rootPatch({}, event, group.kind);
    const labels: Record<string, string> = {
      kind: group.kind,
      ...(group.kind === "epic" ? { run: labelValue(group.groupId, 128)! } : { thread: labelValue(group.groupId, 128)! }),
      status: "running",
      ...(pod ? { sg: pod.group } : {}),
      ...(startsRoot ? patch.set : {}),
    };
    root = await writer.post(group.channel, { text: rootText(event, group, startsRoot), labels, id: group.rootKey });
    // Our post made the root only if its event block carries our eventId (a concurrent delivery may have won).
    if (startsRoot && messageHasEvent(root.text, event.eventId)) {
      return { ...base, status: "created", channel: root.channel, rootKey: group.rootKey, rootId: root.id, messageId: root.id };
    }
  } else if (startsRoot && messageHasEvent(root.text, event.eventId)) {
    return { ...base, status: "duplicate", channel: root.channel, rootKey: group.rootKey, rootId: root.id, messageId: root.id };
  }

  let labels: Record<string, string> | undefined;
  if (bridgeable) {
    // Decided once, from the labels as they are before this message, and stored with the pod's copy
    // so a retry repeats the decision instead of re-judging it against labels that have moved on.
    if (event.data.kind === "checkpoint") labels = await freshLabels(writer, root);
    event = withBridged(event, !labels || shouldBridgeCheckpoint(labels, event));
  }
  const reply = await writer.reply(root.id, { text: eventMarkdown(event), id: evtKey });
  if (bridgeable) {
    // A concurrent delivery of this event may have landed first: its decision stands.
    event = withBridged(event, storedBridge(reply) ?? event.data.bridged === true);
    if (event.data.bridged) await bridgeMessage(writer, feed!, event);
  }
  await patchRoot(writer, root, event, group, false, labels);
  return { ...base, status: "appended", channel: root.channel, rootKey: group.rootKey, rootId: root.id, messageId: reply.id };
}

// Snapshot delivery and terminal events may race across serverless requests.
// Re-evaluate Mission revisions against fresh labels if another writer committed first.
// `known`: the root's labels if the caller just read them. A stale copy fails the CAS and is re-read.
async function patchRoot(
  writer: Board,
  root: MessageView,
  event: RelayEvent,
  group: Grouping,
  replay: boolean,
  known?: Record<string, string>,
) {
  for (let attempt = 0; ; attempt++) {
    const current = (attempt === 0 && known) || (await freshLabels(writer, root));
    const patch = rootPatch(current, event, group.kind, { rootChannel: root.channel, targetChannel: group.channel, replay });
    if (!Object.keys(patch.set).length && !patch.unset.length) return;
    const mission = event.data.workflow === "run-mission";
    const swarmPilot = event.data.workflow === SWARM_PILOT_WORKFLOW;
    const cas = mission || swarmPilot;
    try {
      await writer.label(root.id, {
        ...(Object.keys(patch.set).length ? { set: patch.set } : {}),
        ...(patch.unset.length ? { unset: patch.unset } : {}),
        ...(mission ? { if: { mission: current.mission ?? null, status: current.status ?? null, updated: current.updated ?? null } } : {}),
        ...(swarmPilot ? { if: { sp: current.sp ?? null, status: current.status ?? null, updated: current.updated ?? null } } : {}),
      });
      return;
    } catch (error) {
      if (!cas || attempt >= 3 || !(error instanceof BoardError) || error.code !== "label_conflict") throw error;
    }
  }
}

/**
 * Ingests one envelope (or a `relay.batch` of them, in order). Never throws for a bad child
 * event: it's reported as `invalid` and the rest still land. Board errors do throw, so the
 * relay retries the delivery (every write is idempotent). A grouped swarm write the sender may not
 * make throws SwarmAccessError and refuses the whole delivery.
 */
export async function ingestEvent(team: Board, raw: unknown, options: IngestOptions = {}): Promise<IngestResult[]> {
  return ingestDelivery(team, raw, options, new Map());
}

async function ingestDelivery(team: Board, raw: unknown, options: IngestOptions, groups: GroupCache): Promise<IngestResult[]> {
  let event: RelayEvent;
  try {
    event = parseRelayEvent(raw);
  } catch (error) {
    if (error instanceof InvalidRelayEvent) return [{ status: "invalid", reason: error.message }];
    throw error;
  }

  if (event.type === "relay.batch") {
    const children = Array.isArray((event.data as RelayEventData).events) ? ((event.data as RelayEventData).events as unknown[]) : [];
    await preflightBatch(getWriter(team), children, options, groups);
    const results: IngestResult[] = [];
    for (const child of children) {
      if (child && typeof child === "object" && (child as { type?: unknown }).type === "relay.batch") {
        results.push({ status: "ignored", reason: "nested relay.batch" });
        continue;
      }
      results.push(...(await ingestDelivery(team, child, options, groups)));
    }
    return results;
  }
  return [await ingestOne(team, event, options, groups)];
}
