import type { RootPatch } from "./ingest";
import type { RelayEvent, RelayEventData } from "./relay-types";
import { cleanCharter, DIGEST_PREFIX, isSwarmGroup, isSwarmHandle } from "./swarm-group";
import { isTerminal, type EpicStatus } from "./steps";

export const SWARM_PILOT_WORKFLOW = "swarm-pilot";
export const SWARM_BOARD_MESSAGE_TYPE = "swarm.board_message";

const phases = {
  deciding: "Setting up",
  running: "Swarming",
  paused: "Paused",
  blocked: "Blocked",
  "final-qa": "Cold QA",
  "cleanup-pending": "Cleaning up VMs",
  complete: "Candidate verified",
  "no-improvement": "No improvement",
  "qa-failed": "QA failed",
  incomplete: "Deadline reached",
  cancelled: "Cancelled",
  "stopped-with-progress": "Stopped with progress",
} as const;

export type SwarmPilotPhase = keyof typeof phases;
export type SwarmTopology = "competitive" | "partitioned";
export type SwarmMessageKind =
  | "finding"
  | "dead-end"
  | "interface"
  | "warning"
  | "checkpoint"
  | "question"
  | "reply"
  | "directive"
  | "status";

const topologies: readonly SwarmTopology[] = ["competitive", "partitioned"];
const messageKinds: readonly SwarmMessageKind[] = [
  "finding",
  "dead-end",
  "interface",
  "warning",
  "checkpoint",
  "question",
  "reply",
  "directive",
  "status",
];
const terminalPhases: ReadonlySet<SwarmPilotPhase> = new Set([
  "complete",
  "no-improvement",
  "qa-failed",
  "incomplete",
  "cancelled",
  "stopped-with-progress",
]);

export interface SwarmObjectiveSummary {
  slug: string;
  baseline: number;
  direction: "higher" | "lower";
  best?: number;
  unit?: string;
}

export interface SwarmPilotSummary {
  id: string;
  repo?: string;
  topology: SwarmTopology;
  phase: SwarmPilotPhase;
  revision: number;
  vmUsed: number;
  vmLeft: number;
  vmCreates: number;
  vmMaxCreates: number;
  boardMessages: number;
  qaRounds: number;
  qaPassed?: boolean;
  objective?: SwarmObjectiveSummary;
}

export interface SwarmWorker {
  id: string;
  role: string;
  model?: string;
  state: string;
  score?: number;
  sha?: string;
}

export interface SwarmBoardMessage {
  seq: number;
  at: string;
  from: string;
  to: string;
  kind: SwarmMessageKind;
  files: string[];
  branch?: string;
  sha?: string;
  body: string;
}

const count = (n: unknown): n is number => typeof n === "number" && Number.isSafeInteger(n) && n >= 0;
const finite = (n: unknown): n is number => typeof n === "number" && Number.isFinite(n);
const slug = (s: unknown): s is string => typeof s === "string" && /^[a-z][a-z0-9-]{0,39}$/.test(s);
const repoName = (s: unknown): s is string => typeof s === "string" && /^[\w-]{1,39}\/[\w.-]{1,100}$/.test(s);
const shaHex = (s: unknown): s is string => typeof s === "string" && /^[a-f0-9]{40}$/.test(s);
const phaseName = (s: unknown): s is SwarmPilotPhase => typeof s === "string" && Object.hasOwn(phases, s);
const topologyName = (s: unknown): s is SwarmTopology => typeof s === "string" && (topologies as readonly string[]).includes(s);
const kindName = (s: unknown): s is SwarmMessageKind => typeof s === "string" && (messageKinds as readonly string[]).includes(s);
const cleanText = (s: unknown, max: number): string | undefined => {
  if (typeof s !== "string") return undefined;
  const trimmed = s.replace(/\0/g, "").trim();
  if (!trimmed) return undefined;
  return trimmed.length > max ? `${trimmed.slice(0, max - 1)}…` : trimmed;
};
const utf8 = new TextEncoder();
/** Like cleanText, but capped in UTF-8 bytes (ellipsis included), never splitting a character. */
const cleanBytes = (s: unknown, max: number): string | undefined => {
  const trimmed = cleanText(s, Infinity);
  if (!trimmed || utf8.encode(trimmed).length <= max) return trimmed;
  let out = "";
  let used = utf8.encode("…").length;
  for (const char of trimmed) {
    used += utf8.encode(char).length;
    if (used > max) break;
    out += char;
  }
  return `${out}…`;
};
const cleanField = (s: unknown, max: number): string | undefined => {
  const v = cleanText(s, max);
  return v ? v.replace(/[\r\n;|/]+/g, " ").trim() || undefined : undefined;
};

function parseObjective(raw: unknown): SwarmObjectiveSummary | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const o = raw as Record<string, unknown>;
  if (!slug(o.slug) || !finite(o.baseline) || (o.direction !== "higher" && o.direction !== "lower")) return undefined;
  const best = finite(o.best) ? o.best : undefined;
  const unit = cleanField(o.unit, 24);
  return { slug: o.slug, baseline: o.baseline, direction: o.direction, ...(best !== undefined ? { best } : {}), ...(unit ? { unit } : {}) };
}

export function parseSwarmWorkers(raw: unknown): SwarmWorker[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out: SwarmWorker[] = [];
  for (const item of raw.slice(0, 16)) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const w = item as Record<string, unknown>;
    const id = cleanField(w.id, 16);
    const role = cleanField(w.role, 32);
    const state = cleanField(w.state, 24);
    if (!id || !role || !state) continue;
    out.push({
      id,
      role,
      state,
      ...(cleanField(w.model, 64) ? { model: cleanField(w.model, 64) } : {}),
      ...(finite(w.score) ? { score: w.score } : {}),
      ...(shaHex(w.sha) ? { sha: w.sha } : {}),
    });
  }
  return out.length > 0 ? out : undefined;
}

export function parseSwarmReviews(raw: unknown): Record<string, string> | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const out: Record<string, string> = {};
  for (const [role, verdict] of Object.entries(raw as Record<string, unknown>)) {
    if (!["review", "browser-qa"].includes(role)) continue;
    if (typeof verdict === "string" && ["pass", "fail", "missing"].includes(verdict)) out[role] = verdict;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

const MESSAGE_BYTES = 800;
const DIGEST_BYTES = 3072;

/** The Lead pod's `[digest]` directive: the living brief every pod reads. */
function isDigest(d: Record<string, unknown>): boolean {
  return (
    d.kind === "directive" &&
    isSwarmGroup(d.swarmGroup) &&
    d.pilotId === d.swarmGroup &&
    typeof d.body === "string" &&
    d.body.startsWith(DIGEST_PREFIX)
  );
}

export function parseSwarmMessage(data: Record<string, unknown>, fallbackAt: string): SwarmBoardMessage | null {
  if (!count(data.seq) || data.seq < 1 || !kindName(data.kind)) return null;
  const from = cleanField(data.from, 32);
  const to = cleanField(data.to, 32) ?? "all";
  const body = cleanBytes(data.body, isDigest(data) ? DIGEST_BYTES : MESSAGE_BYTES);
  if (!from || !body) return null;
  const files = Array.isArray(data.files)
    ? data.files.slice(0, 10).map((f) => cleanText(f, 200)).filter((f): f is string => Boolean(f))
    : [];
  const branch = cleanText(data.branch, 160);
  const sha = shaHex(data.sha) ? data.sha : undefined;
  const at = typeof data.at === "string" && !Number.isNaN(Date.parse(data.at)) ? data.at : fallbackAt;
  return { seq: data.seq, at, from, to, kind: data.kind, files, ...(branch ? { branch } : {}), ...(sha ? { sha } : {}), body };
}

function snapshot(d: RelayEventData): SwarmPilotSummary | undefined {
  const id = d.pilotId;
  const phase = d.pilotPhase;
  const topology = d.topology;
  const revision = d.pilotRevision;
  const vmUsed = d.vmUsed;
  const vmLeft = d.vmLeft;
  const vmCreates = d.vmCreates;
  const vmMaxCreates = d.vmMaxCreates;
  const boardMessages = d.boardMessages;
  const qaRounds = d.qaRounds ?? 0;
  if (
    !slug(id) ||
    !phaseName(phase) ||
    !topologyName(topology) ||
    !count(revision) ||
    !count(vmUsed) ||
    !count(vmLeft) ||
    !count(vmCreates) ||
    !count(vmMaxCreates) ||
    !count(boardMessages) ||
    !count(qaRounds)
  ) {
    return undefined;
  }
  const qaPassed = typeof d.qaPassed === "boolean" ? d.qaPassed : undefined;
  const objective = parseObjective(d.objective);
  return {
    id,
    repo: repoName(d.repo) ? d.repo : undefined,
    topology,
    phase,
    revision,
    vmUsed,
    vmLeft,
    vmCreates,
    vmMaxCreates,
    boardMessages,
    qaRounds,
    ...(qaPassed !== undefined ? { qaPassed } : {}),
    ...(objective ? { objective } : {}),
  };
}

export function swarmPilotBadge(sp: SwarmPilotSummary | undefined, status: EpicStatus): string | undefined {
  if (!sp) return undefined;
  if (sp.phase === "complete" && status === "completed") return "Candidate ready";
  if (sp.phase === "no-improvement") return "No improvement";
  if (sp.phase === "qa-failed") return "QA failed";
  if (sp.phase === "stopped-with-progress") return "Stopped with progress";
  if (sp.phase === "final-qa") return "Cold QA";
  return undefined;
}

export function swarmPilotStatus(phase: SwarmPilotPhase): EpicStatus {
  if (phase === "complete") return "completed";
  if (phase === "cancelled") return "cancelled";
  if (phase === "paused" || phase === "blocked") return "paused";
  if (phase === "no-improvement" || phase === "qa-failed" || phase === "incomplete" || phase === "stopped-with-progress") {
    return "stopped";
  }
  return "running";
}

export function swarmPhaseLabel(phase: SwarmPilotPhase): string {
  return phases[phase];
}

export function swarmPhaseTerminal(phase: SwarmPilotPhase | undefined): boolean {
  return phase !== undefined && terminalPhases.has(phase);
}

export function swarmPilotSucceeded(outcome: string): boolean {
  return outcome === "complete";
}

export function formatObjectiveDelta(o: SwarmObjectiveSummary): string | undefined {
  if (o.best === undefined || o.baseline === 0) return undefined;
  const pct = ((o.best - o.baseline) / Math.abs(o.baseline)) * 100;
  const sign = pct > 0 ? "+" : "";
  return `${sign}${pct.toFixed(1)}%`;
}

// Compact single label keeps root well under Vercel Board's 16-label cap:
// `<rev>/<topology>/<phase>/<vmUsed>/<vmLeft>/<vmCreates>/<vmMaxCreates>/<boardMessages>/<qaRounds>/<qaPassed>[;<slug>;<baseline>;<dir>;<best>;<unit>]`
// A grouped pod that has bridged a checkpoint appends its throttle state as a seventh `;` field,
// `<bridgedAt ms, base 36>:<best bridged score>`, instead of spending another label on it.
function encodeSwarmPilot(sp: SwarmPilotSummary | undefined, bridge?: BridgeState): string {
  const summary = sp ? encodeSummary(sp) : "";
  if (!bridge) return summary;
  const fields = summary.split(";");
  while (fields.length < 6) fields.push("");
  return [...fields, `${bridge.at.toString(36)}:${bridge.best ?? ""}`].join(";");
}

function encodeSummary(sp: SwarmPilotSummary): string {
  const core = [
    sp.revision,
    sp.topology,
    sp.phase,
    sp.vmUsed,
    sp.vmLeft,
    sp.vmCreates,
    sp.vmMaxCreates,
    sp.boardMessages,
    sp.qaRounds,
    sp.qaPassed === true ? "1" : sp.qaPassed === false ? "0" : "",
  ].join("/");
  if (!sp.objective) return core;
  const o = sp.objective;
  return [core, o.slug, String(o.baseline), o.direction, o.best !== undefined ? String(o.best) : "", o.unit ?? ""].join(";");
}

interface BridgeState {
  /** Event time of the pod's last bridged checkpoint. */
  at: number;
  /** Best score the pod has bridged. */
  best?: number;
}

function readBridgeState(labels: Record<string, string>): BridgeState | undefined {
  const [at, best] = labels.sp?.split(";")[6]?.split(":") ?? [];
  if (!at) return undefined;
  const ms = parseInt(at, 36);
  return Number.isFinite(ms) ? { at: ms, ...(best ? { best: Number(best) } : {}) } : undefined;
}

const beats = (labels: Record<string, string>, score: number, prior: number) =>
  readSwarmPilot(labels)?.objective?.direction === "lower" ? score < prior : score > prior;

/** Whether other pods should see this message at all. Checkpoints are also throttled, below. */
export function isBridgeable(event: RelayEvent): boolean {
  const d = event.data;
  if (event.type !== SWARM_BOARD_MESSAGE_TYPE || d.workflow !== SWARM_PILOT_WORKFLOW || !d.swarmGroup || d.to !== "all") return false;
  if (d.kind === "directive") return d.pilotId === d.swarmGroup;
  return d.kind === "checkpoint" || d.kind === "dead-end" || d.kind === "warning" || d.kind === "interface";
}

export const CHECKPOINT_BRIDGE_MS = 5 * 60_000;

/**
 * Keeps ten pods' checkpoints inside the feed thread's 500-reply read cap: the pod's first, one that
 * beats its best score so far (bridged, or reported by its snapshot), a forced one, or one at least
 * five minutes after the last. Decided from the pod root's labels and event times alone.
 */
export function shouldBridgeCheckpoint(labels: Record<string, string>, event: RelayEvent): boolean {
  const state = readBridgeState(labels);
  const { score, forceBridge } = event.data;
  if (!state || forceBridge === true) return true;
  if (Date.parse(event.timestamp) - state.at >= CHECKPOINT_BRIDGE_MS) return true;
  if (!finite(score)) return false;
  return [state.best, readSwarmPilot(labels)?.objective?.best].every((prior) => prior === undefined || beats(labels, score, prior));
}

function advanceBridge(labels: Record<string, string>, event: RelayEvent): BridgeState | undefined {
  const state = readBridgeState(labels);
  if (event.data.kind !== "checkpoint" || event.data.bridged !== true) return state;
  const score = event.data.score;
  const best = finite(score) && (state?.best === undefined || beats(labels, score, state.best)) ? score : state?.best;
  return { at: Math.max(state?.at ?? 0, Date.parse(event.timestamp)), ...(best !== undefined ? { best } : {}) };
}

export function readSwarmPilot(labels: Record<string, string>): SwarmPilotSummary | undefined {
  if (labels.workflow !== SWARM_PILOT_WORKFLOW || !labels.sp || !labels.pid) return undefined;
  const [core, objSlug, baselineStr, dir, bestStr, unit] = labels.sp.split(";");
  const parts = core.split("/");
  if (parts.length < 9) return undefined;
  const [revStr, topology, phase, vmUsedStr, vmLeftStr, vmCreatesStr, vmMaxCreatesStr, msgsStr, qaRoundsStr, qaPassedStr] = parts;
  const objective =
    objSlug && baselineStr !== undefined && (dir === "higher" || dir === "lower")
      ? parseObjective({
          slug: objSlug,
          baseline: Number(baselineStr),
          direction: dir,
          best: bestStr ? Number(bestStr) : undefined,
          unit: unit || undefined,
        })
      : undefined;
  return snapshot({
    pilotId: labels.pid,
    repo: labels.repo,
    topology,
    pilotPhase: phase,
    pilotRevision: Number(revStr),
    vmUsed: Number(vmUsedStr),
    vmLeft: Number(vmLeftStr),
    vmCreates: Number(vmCreatesStr),
    vmMaxCreates: Number(vmMaxCreatesStr),
    boardMessages: Number(msgsStr),
    qaRounds: Number(qaRoundsStr),
    qaPassed: qaPassedStr === "1" ? true : qaPassedStr === "0" ? false : undefined,
    objective,
  });
}

// Sanitize before persisting to @vercel/board: keep structured summary or validated board message, strip everything else.
export function publicSwarmPilotEvent(event: RelayEvent): RelayEvent {
  const d = event.data;
  const data: RelayEventData = { workflow: SWARM_PILOT_WORKFLOW };
  for (const key of ["projectId", "workflowRunId"] as const) {
    if (typeof d[key] === "string" && /^[\w.:-]{1,200}$/.test(d[key])) data[key] = d[key];
  }
  if (repoName(d.repo)) data.repo = d.repo;
  if (slug(d.pilotId)) {
    data.pilotId = d.pilotId;
    data.title = `Swarm · ${d.pilotId}`;
  }
  if (isSwarmGroup(d.swarmGroup)) {
    data.swarmGroup = d.swarmGroup;
    if (isSwarmHandle(d.ownerHandle)) data.ownerHandle = d.ownerHandle;
  }

  if (event.type === SWARM_BOARD_MESSAGE_TYPE) {
    const msg = parseSwarmMessage(d, event.timestamp);
    if (msg) {
      data.seq = msg.seq;
      data.at = msg.at;
      data.from = msg.from;
      data.to = msg.to;
      data.kind = msg.kind;
      data.files = msg.files;
      if (msg.branch) data.branch = msg.branch;
      if (msg.sha) data.sha = msg.sha;
      data.body = msg.body;
      // A digest is up to 3 KiB: repeating it in the prose would push the message past the Board's cap.
      data.summary = `${msg.from} (${msg.kind}): ${isDigest(d) ? cleanText(msg.body.split("\n")[0], 200) : msg.body}`;
      if (finite(d.score)) data.score = d.score;
      if (d.forceBridge === true) data.forceBridge = true;
    }
    return { ...event, data };
  }

  if (data.swarmGroup && d.swarmCharter !== undefined) data.swarmCharter = cleanCharter(d.swarmCharter, data.swarmGroup as string);

  const sp = snapshot(d);
  if (sp) {
    data.topology = sp.topology;
    data.pilotPhase = sp.phase;
    data.pilotRevision = sp.revision;
    data.vmUsed = sp.vmUsed;
    data.vmLeft = sp.vmLeft;
    data.vmCreates = sp.vmCreates;
    data.vmMaxCreates = sp.vmMaxCreates;
    data.boardMessages = sp.boardMessages;
    data.qaRounds = sp.qaRounds;
    if (sp.qaPassed !== undefined) data.qaPassed = sp.qaPassed;
    if (sp.objective) data.objective = sp.objective;
    data.step = phases[sp.phase];
    const scoreNote =
      sp.objective?.best !== undefined
        ? ` · ${sp.objective.slug}: ${sp.objective.best.toLocaleString("en-US")}${sp.objective.unit ? ` ${sp.objective.unit}` : ""} (${formatObjectiveDelta(sp.objective) ?? ""})`
        : "";
    data.summary = `${sp.topology} · ${phases[sp.phase]}${scoreNote} · ${sp.boardMessages} board msg${sp.boardMessages === 1 ? "" : "s"}`;
  }
  const workers = parseSwarmWorkers(d.workers);
  if (workers) data.workers = workers;
  const reviews = parseSwarmReviews(d.reviews);
  if (reviews) data.reviews = reviews;
  if (shaHex(d.candidateSha)) data.candidateSha = d.candidateSha;
  const compareUrl = cleanText(d.compareUrl, 256);
  if (
    compareUrl &&
    /^https:\/\/github\.com\/[\w-]{1,39}\/[\w.-]{1,100}\/compare\/[a-f0-9]{40}\.\.\.[a-f0-9]{40}$/.test(compareUrl) &&
    (!data.repo || compareUrl.startsWith(`https://github.com/${data.repo}/compare/`))
  ) {
    data.compareUrl = compareUrl;
  }
  if (typeof d.outcome === "string" && phaseName(d.outcome)) data.outcome = d.outcome;
  if (typeof d.workflowStatus === "string" && /^(running|waiting|paused|completed|stopped|failed|cancelled)$/.test(d.workflowStatus)) {
    data.workflowStatus = d.workflowStatus;
  }
  const reason = cleanText(d.reason, 240);
  if (reason) data.reason = reason;
  return { ...event, data };
}

export function swarmPilotPatch(current: Record<string, string>, event: RelayEvent): RootPatch {
  const d = event.data;
  if (d.workflow !== SWARM_PILOT_WORKFLOW) return { set: {}, unset: [] };
  const empty: RootPatch = { set: {}, unset: [] };
  if ((current.pid && d.pilotId && d.pilotId !== current.pid) || (current.repo && d.repo && d.repo !== current.repo)) {
    return empty;
  }
  // A pod belongs to one group for good, and only grouped (owner-checked) events move its labels.
  if (current.sg && current.sg !== d.swarmGroup) return empty;

  const prev = readSwarmPilot(current);
  const set: Record<string, string> = { workflow: SWARM_PILOT_WORKFLOW };
  if (repoName(d.repo)) set.repo = d.repo;
  if (slug(d.pilotId)) {
    set.pid = d.pilotId;
    set.title = `Swarm · ${d.pilotId}`;
  }
  if (isSwarmGroup(d.swarmGroup)) set.sg = d.swarmGroup;

  // Board messages advance `updated` and boardMessages counter without overwriting a newer control snapshot.
  if (event.type === SWARM_BOARD_MESSAGE_TYPE) {
    const isNewer = !current.updated || Date.parse(event.timestamp) >= Date.parse(current.updated);
    if (isNewer) set.updated = event.timestamp;
    const bridge = advanceBridge(current, event);
    const seq = count(d.seq) ? d.seq : 0;
    if (prev || bridge) {
      set.sp = encodeSwarmPilot(prev && { ...prev, boardMessages: Math.max(prev.boardMessages, seq) }, bridge);
    }
    for (const key of Object.keys(set)) if (set[key] === current[key]) delete set[key];
    return { set, unset: [] };
  }

  const next = snapshot(d);
  if (!next) return empty;
  if (prev && next.revision < prev.revision) return empty;
  if (isTerminal(current.status) && prev && next.revision <= prev.revision && !terminalPhases.has(next.phase)) {
    return empty;
  }

  const merged: SwarmPilotSummary = prev ? { ...next, boardMessages: Math.max(prev.boardMessages, next.boardMessages) } : next;
  set.updated = event.timestamp;
  set.sp = encodeSwarmPilot(merged, readBridgeState(current));
  set.step = phases[merged.phase];
  set.status = swarmPilotStatus(merged.phase);

  if (shaHex(d.candidateSha)) set.sha = d.candidateSha;
  const compareUrl = cleanText(d.compareUrl, 256);
  if (
    compareUrl &&
    /^https:\/\/github\.com\/[\w-]{1,39}\/[\w.-]{1,100}\/compare\/[a-f0-9]{40}\.\.\.[a-f0-9]{40}$/.test(compareUrl) &&
    (!set.repo || compareUrl.startsWith(`https://github.com/${set.repo}/compare/`))
  ) {
    set.compare = compareUrl;
  }

  const reason = cleanText(d.reason, 200);
  if (set.status === "paused") {
    set.blocker = reason ?? (merged.phase === "paused" ? "Pilot paused. Resume in T3." : "Pilot blocked. Check T3.");
  } else if (set.status === "stopped" && reason) {
    set.blocker = reason;
  } else if (merged.phase === "complete") {
    set.blocker = "Candidate verified on private branch. Review before merging to main.";
  }

  const unset = current.blocker && !set.blocker ? ["blocker"] : [];
  for (const key of Object.keys(set)) if (set[key] === current[key]) delete set[key];
  return { set, unset };
}
