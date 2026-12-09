/**
 * Six-stage progress: Plan → Review → Build → QA → CI → Ship.
 *
 * Progress is derived from "observations" (one per step-ish event). The detail view builds
 * them from the full timeline; cards rebuild them from the root's compact `stages` + `step`
 * labels, so the list never needs to read every thread.
 */

export const STAGES = ["plan", "review", "build", "qa", "ci", "ship"] as const;
export type Stage = (typeof STAGES)[number];

export const STAGE_LABELS: Record<Stage, string> = {
  plan: "Plan",
  review: "Review",
  build: "Build",
  qa: "QA",
  ci: "CI",
  ship: "Ship",
};

export type EpicStatus = "running" | "paused" | "merged" | "completed" | "stopped" | "cancelled";
export const TERMINAL_STATUSES: readonly EpicStatus[] = ["merged", "completed", "stopped", "cancelled"];
export const ACTIVE_STATUSES: readonly EpicStatus[] = ["running", "paused"];
export const SHIPPED_STATUSES: readonly EpicStatus[] = ["merged", "completed"];

export function isTerminal(status: string | undefined): boolean {
  return TERMINAL_STATUSES.includes(status as EpicStatus);
}

export function normalizeStatus(status: string | undefined): EpicStatus {
  const all: EpicStatus[] = ["running", "paused", "merged", "completed", "stopped", "cancelled"];
  return all.includes(status as EpicStatus) ? (status as EpicStatus) : "running";
}

export type StageState = "pending" | "active" | "completed" | "blocked" | "failed";

export interface StageProgress {
  stage: Stage;
  label: string;
  state: StageState;
  /** How many times the stage was entered (qa-r1, qa-r2 → 2). */
  rounds: number;
}

/** Order matters: review is checked before plan (`plan-review`), and before build (`code-review`). */
const STAGE_PATTERNS: [Stage, RegExp][] = [
  ["review", /^(plan[-_]?review|review|spec[-_]?review|code[-_]?review)/i],
  ["plan", /^(plan|planning|spec|design)/i],
  ["build", /^(build|implement|fix|code|dev)/i],
  ["qa", /^(qa|test|verify|browser[-_]?qa)/i],
  ["ci", /^(ci|pr|checks|preview|ready[-_]?to[-_]?merge)/i],
  ["ship", /^(ship|merge|merged|done)/i],
];

/** Maps a step or phase name (`plan-v1`, `fix-r2`, `qa-r1`) to its stage, or null. */
export function stageForStep(step: string | undefined | null): Stage | null {
  if (!step) return null;
  const s = step.trim();
  for (const [stage, re] of STAGE_PATTERNS) if (re.test(s)) return stage;
  return null;
}

const SUCCESS_OUTCOMES = new Set(["completed", "complete", "success", "succeeded", "ok", "passed", "pass", "approved", "merged", "done"]);
const FAILURE_OUTCOMES = new Set(["failed", "failure", "error", "errored", "rejected", "changes_requested", "interrupted", "aborted", "timeout", "timed_out"]);

/** true for a successful outcome, false for a failed one, undefined when unknown or still going. */
export function outcomeOk(outcome: string | undefined | null): boolean | undefined {
  if (!outcome) return undefined;
  const o = outcome.trim().toLowerCase();
  if (SUCCESS_OUTCOMES.has(o)) return true;
  if (FAILURE_OUTCOMES.has(o)) return false;
  return undefined;
}

export interface StepObservation {
  stage: Stage;
  /** true: the step settled successfully; false: it failed; undefined: in progress / unknown. */
  ok?: boolean;
}

/** The status a workflow.run_ended event implies. */
export function endedStatus(data: { outcome?: unknown; merged?: unknown; mergeSha?: unknown }): EpicStatus {
  const outcome = typeof data.outcome === "string" ? data.outcome.trim().toLowerCase() : "";
  if (outcome === "merged" || data.merged === true || (typeof data.mergeSha === "string" && data.mergeSha.trim() !== "")) {
    return "merged";
  }
  if (outcome === "cancelled" || outcome === "canceled") return "cancelled";
  if (["stopped", "failed", "error", "aborted"].includes(outcome)) return "stopped";
  return "completed";
}

/**
 * The stage an event observes, if any: its step (or phase), `pr.watch_wake` → CI, and a
 * successful `workflow.run_ended` → Ship.
 */
export function observationForEvent(event: {
  type: string;
  data: { step?: unknown; phase?: unknown; outcome?: unknown; merged?: unknown; mergeSha?: unknown };
}): StepObservation | null {
  const { type, data } = event;
  const stepName = typeof data.step === "string" ? data.step : typeof data.phase === "string" ? data.phase : undefined;
  const outcome = typeof data.outcome === "string" ? data.outcome : undefined;

  if (type === "workflow.run_ended") {
    const status = endedStatus(data);
    if (status === "merged" || status === "completed") return { stage: "ship", ok: true };
    const stage = stageForStep(stepName);
    return stage ? { stage, ok: false } : null;
  }
  if (type === "pr.watch_wake") {
    const stage = stageForStep(stepName) ?? "ci";
    return { stage: stage === "ship" ? "ship" : "ci", ok: outcomeOk(outcome) };
  }
  const stage = stageForStep(stepName);
  if (!stage) return null;
  if (type === "thread.run_settled") return { stage, ok: outcomeOk(outcome) ?? true };
  // needs_input / paused / stall mention the step they're on: it's in progress, not done.
  return { stage, ok: outcome ? outcomeOk(outcome) : undefined };
}

/**
 * The six stages' states from observations in chronological order.
 * - stages before the current one are completed;
 * - the current one is active (running), blocked (paused), failed (stopped/cancelled or a
 *   failed step), or completed — and then the next is active while running;
 * - later stages are pending (they keep their round counts, e.g. QA ×1 during a fix loop);
 * - merged/completed epics are complete across the board.
 */
export function deriveProgress(observations: readonly StepObservation[], status: EpicStatus): StageProgress[] {
  const rounds: Record<Stage, number> = { plan: 0, review: 0, build: 0, qa: 0, ci: 0, ship: 0 };
  for (const obs of observations) rounds[obs.stage] += 1;
  const make = (stage: Stage, state: StageState): StageProgress => ({
    stage,
    label: STAGE_LABELS[stage],
    state,
    rounds: rounds[stage],
  });

  if (status === "merged" || status === "completed") {
    return STAGES.map((stage) => make(stage, "completed"));
  }

  const last = observations[observations.length - 1];
  if (!last) {
    // Nothing observed yet: the first stage is where the epic is.
    const first: StageState = status === "running" ? "active" : status === "paused" ? "blocked" : "failed";
    return STAGES.map((stage, i) => make(stage, i === 0 ? first : "pending"));
  }

  let currentIdx = STAGES.indexOf(last.stage);
  let currentState: StageState;
  if (status === "stopped" || status === "cancelled") {
    currentState = "failed";
  } else if (last.ok === false) {
    currentState = status === "paused" ? "blocked" : "failed";
  } else if (last.ok === true) {
    // The step finished: the next stage is the one in play.
    if (currentIdx < STAGES.length - 1) {
      currentIdx += 1;
      currentState = status === "paused" ? "blocked" : "active";
    } else {
      currentState = "completed";
    }
  } else {
    currentState = status === "paused" ? "blocked" : "active";
  }

  return STAGES.map((stage, i) => {
    if (i < currentIdx) return make(stage, "completed");
    if (i === currentIdx) return make(stage, currentState);
    return make(stage, "pending");
  });
}

/* ------------------------------------------------------------------------------------------ */
/* Compact label encoding used on epic roots so cards render without reading whole threads.   */
/* `stages`: "plan:2,review:1,build:2,qa:2" (rounds); `step`: latest step name;                */
/* `stepok`: "1" | "0" | "" — whether the latest step settled ok.                              */
/* ------------------------------------------------------------------------------------------ */

export function encodeStages(rounds: Partial<Record<Stage, number>>): string {
  return STAGES.filter((s) => (rounds[s] ?? 0) > 0)
    .map((s) => `${s}:${rounds[s]}`)
    .join(",");
}

export function decodeStages(value: string | undefined): Partial<Record<Stage, number>> {
  const out: Partial<Record<Stage, number>> = {};
  if (!value) return out;
  for (const part of value.split(",")) {
    const [name, count] = part.split(":");
    if (name && (STAGES as readonly string[]).includes(name)) {
      const n = Number(count);
      if (Number.isFinite(n) && n > 0) out[name as Stage] = Math.floor(n);
    }
  }
  return out;
}

/**
 * Rebuilds observations from root labels: every stage seen, in stage order (repeated per
 * round), with the latest stage last so it drives the current position.
 */
export function observationsFromLabels(labels: Record<string, string | undefined>): StepObservation[] {
  const rounds = decodeStages(labels.stages);
  const current = (labels.stage as Stage | undefined) && (STAGES as readonly string[]).includes(labels.stage ?? "")
    ? (labels.stage as Stage)
    : stageForStep(labels.step);
  const out: StepObservation[] = [];
  for (const stage of STAGES) {
    if (stage === current) continue;
    for (let i = 0; i < (rounds[stage] ?? 0); i++) out.push({ stage, ok: true });
  }
  if (current) {
    const n = Math.max(1, rounds[current] ?? 1);
    for (let i = 0; i < n - 1; i++) out.push({ stage: current, ok: true });
    const ok = labels.stepok === "1" ? true : labels.stepok === "0" ? false : undefined;
    out.push({ stage: current, ok });
  }
  return out;
}

/* ------------------------------------------------------------------------------------------ */
/* Link + SHA extraction                                                                      */
/* ------------------------------------------------------------------------------------------ */

export interface EpicLinks {
  pr?: string;
  prNumber?: string;
  preview?: string;
  /** mergeSha when merged, else headSha. */
  sha?: string;
  headSha?: string;
  mergeSha?: string;
}

function isHttpUrl(value: unknown): value is string {
  if (typeof value !== "string") return false;
  try {
    const url = new URL(value);
    return url.protocol === "https:" || url.protocol === "http:";
  } catch {
    return false;
  }
}

const SHA_RE = /^[0-9a-f]{7,40}$/i;

/** Pulls safe PR / preview URLs and SHAs out of event data (latest value wins when folded). */
export function extractLinks(data: Record<string, unknown>): EpicLinks {
  const links: EpicLinks = {};
  if (isHttpUrl(data.prUrl)) links.pr = data.prUrl;
  if (typeof data.prNumber === "number" || typeof data.prNumber === "string") {
    const n = String(data.prNumber).replace(/^#/, "").trim();
    if (/^\d+$/.test(n)) links.prNumber = n;
  }
  if (!links.prNumber && links.pr) {
    const m = /\/pull\/(\d+)/.exec(links.pr);
    if (m) links.prNumber = m[1];
  }
  if (isHttpUrl(data.previewUrl)) links.preview = data.previewUrl;
  if (typeof data.mergeSha === "string" && SHA_RE.test(data.mergeSha)) links.mergeSha = data.mergeSha.toLowerCase();
  if (typeof data.headSha === "string" && SHA_RE.test(data.headSha)) links.headSha = data.headSha.toLowerCase();
  const sha = links.mergeSha ?? links.headSha;
  if (sha) links.sha = sha;
  return links;
}

export function foldLinks(all: readonly EpicLinks[]): EpicLinks {
  const out: EpicLinks = {};
  for (const links of all) {
    for (const [key, value] of Object.entries(links) as [keyof EpicLinks, string | undefined][]) {
      if (value) out[key] = value;
    }
  }
  return out;
}
