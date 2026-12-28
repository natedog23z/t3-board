import type { RootPatch } from "./ingest";
import type { RelayEvent, RelayEventData } from "./relay-types";
import { isTerminal, type EpicStatus } from "./steps";

const phases = {
  deciding: "Choosing next wave",
  running: "Wave in progress",
  paused: "Paused",
  stopping: "Stopping",
  "final-qa": "Final QA",
  blocked: "Blocked",
  incomplete: "Goal incomplete",
  complete: "Goal verified",
  cancelled: "Cancelled",
  "stopped-with-progress": "Stopped with progress",
  "cleanup-pending": "Cleanup pending",
  publishing: "Publishing",
  "awaiting-ci": "Waiting for CI",
  landed: "Landed on trunk",
  merged: "Merged PR",
  "ready-for-owner": "PR ready to merge",
  "qa-p0-blocker": "Stopped · P0 blocker",
} as const;

const publishModes = ["candidate", "trunk", "pr-safe", "pr-auto"] as const;
const outcomes = ["complete", "incomplete", "blocked", "cancelled", "stopped-with-progress", "landed", "merged", "ready-for-owner", "qa-p0-blocker"];

/** Outcomes that end well, given a matching phase, a completed parent and a commit. */
const successes: Record<string, EpicStatus> = {
  complete: "completed",
  landed: "completed",
  merged: "merged",
  // Same as run-epic's owner handoff: the run is done, the merge is the owner's.
  "ready-for-owner": "completed",
};

export interface Mission {
  native?: string;
  id: string;
  repo?: string;
  phase: keyof typeof phases;
  revision: number;
  wave: number;
  maxWaves: number;
  vmCreatesLeft: number;
  vmMinutesLeft: number;
  steeringRevision: number;
  publishMode?: (typeof publishModes)[number];
  itemId?: string;
  qaRounds?: number;
  qaCapped?: boolean;
  followUpCount?: number;
}

const count = (n: unknown): n is number => typeof n === "number" && Number.isSafeInteger(n) && n >= 0;
const slug = (s: unknown): s is string => typeof s === "string" && /^[a-z][a-z0-9-]{0,39}$/.test(s);
const repoName = (s: unknown): s is string => typeof s === "string" && /^[\w-]{1,39}\/[\w.-]{1,100}$/.test(s);
const phaseName = (s: unknown): s is Mission["phase"] => typeof s === "string" && Object.hasOwn(phases, s);
const matches = (s: unknown, re: RegExp) => (typeof s === "string" && re.test(s) ? s : undefined);
const upTo = (n: unknown, max: number) => (count(n) && n <= max ? n : undefined);

export const missionSucceeded = (outcome: string) => Object.hasOwn(successes, outcome);

function snapshot(d: RelayEventData): Mission | undefined {
  const { missionId: id, missionPhase: phase, missionRevision: revision, missionWave: wave,
    missionMaxWaves: maxWaves, vmCreatesLeft, vmMinutesLeft, steeringRevision } = d;
  if (!slug(id) || !phaseName(phase) || !count(revision) || !count(wave) || !count(maxWaves) ||
    !maxWaves || wave > maxWaves || !count(vmCreatesLeft) || !count(vmMinutesLeft) || !count(steeringRevision)) return;
  const native = matches(d.native, /^(plan|code|hill|review|browser-qa|qa|publish|idle)\/\d{1,6}\/\d{1,6}\/(none|cleanup|blocked|wake|retry|failed)\/[01]\/\d$/);
  return { native, id, phase, revision, wave, maxWaves, vmCreatesLeft, vmMinutesLeft, steeringRevision,
    repo: repoName(d.repo) ? d.repo : undefined,
    publishMode: publishModes.find((mode) => mode === d.publishMode),
    itemId: matches(d.itemId, /^[A-Za-z0-9._-]{1,64}$/),
    qaRounds: upTo(d.qaRounds, 3),
    qaCapped: typeof d.qaCapped === "boolean" ? d.qaCapped : undefined,
    followUpCount: upTo(d.followUpCount, 200) };
}

function publication(d: RelayEventData) {
  const sha = /^[a-f0-9]{40}$/;
  const repo = repoName(d.repo) ? d.repo : undefined;
  const prUrl = matches(d.prUrl, /^https:\/\/github\.com\/[\w-]{1,39}\/[\w.-]{1,100}\/pull\/[1-9]\d{0,9}$/);
  const compareUrl = matches(d.compareUrl, /^https:\/\/github\.com\/[\w-]{1,39}\/[\w.-]{1,100}\/compare\/[a-f0-9]{40}\.\.\.[a-f0-9]{40}$/);
  return {
    missionSha: matches(d.missionSha, sha),
    publishedSha: matches(d.publishedSha, sha),
    mergeSha: matches(d.mergeSha, sha),
    prUrl: prUrl && (!repo || prUrl.startsWith(`https://github.com/${repo}/pull/`)) ? prUrl : undefined,
    prNumber: count(d.prNumber) && d.prNumber > 0 ? d.prNumber : undefined,
    compareUrl: compareUrl && (!repo || compareUrl.startsWith(`https://github.com/${repo}/compare/`)) ? compareUrl : undefined,
  };
}

/** "QA round 2/3", "QA capped (0 P0) · 2 follow-ups", or undefined before the first round. */
export function qaProgress(m: Mission): string | undefined {
  const qa = m.qaCapped && m.phase !== "qa-p0-blocker" ? "QA capped (0 P0)" : m.qaRounds ? `QA round ${m.qaRounds}/3` : undefined;
  const followUps = m.followUpCount ? `${m.followUpCount} follow-up${m.followUpCount === 1 ? "" : "s"}` : undefined;
  return [qa, followUps].filter(Boolean).join(" · ") || undefined;
}

/** A more specific badge than the generic status, when the card reached that outcome. */
export function missionBadge(m: Mission | undefined, status: EpicStatus): string | undefined {
  if (m?.phase === "stopped-with-progress" && status === "stopped") return "Stopped with progress";
  if (m?.phase === "ready-for-owner" && status === "completed") return "PR ready";
  if (m?.phase === "landed" && status === "completed") return "Landed";
}

// Board persists even the event envelope. Strip free text, step details and unknown fields before writing.
export function publicMissionEvent(event: RelayEvent): RelayEvent {
  const d = event.data;
  const data: RelayEventData = { workflow: "run-mission" };
  for (const key of ["projectId", "workflowRunId"] as const) {
    if (typeof d[key] === "string" && /^[\w.:-]{1,200}$/.test(d[key])) data[key] = d[key];
  }
  if (repoName(d.repo)) data.repo = d.repo;
  if (slug(d.missionId)) {
    data.missionId = d.missionId;
    data.title = "Mission · " + d.missionId;
  }
  const m = snapshot(d);
  if (m) {
    if (m.native) data.native = m.native;
    data.missionRevision = m.revision;
    data.missionPhase = m.phase;
    data.missionWave = m.wave;
    data.missionMaxWaves = m.maxWaves;
    data.vmMinutesLeft = m.vmMinutesLeft;
    data.vmCreatesLeft = m.vmCreatesLeft;
    data.steeringRevision = m.steeringRevision;
    data.step = phases[m.phase];
    const qa = qaProgress(m);
    data.summary = `${m.native ? "Attempt" : "Wave"} ${m.wave} of ${m.maxWaves} · Revision ${m.revision}${qa ? ` · ${qa}` : ""}`;
    const { publishMode, itemId, qaRounds, qaCapped, followUpCount } = m;
    for (const [key, value] of Object.entries({ publishMode, itemId, qaRounds, qaCapped, followUpCount, ...publication(d) })) {
      if (value !== undefined) data[key] = value;
    }
  }
  if (typeof d.outcome === "string" && outcomes.includes(d.outcome)) data.outcome = d.outcome;
  if (typeof d.workflowStatus === "string" && /^(running|waiting|paused|completed|stopped|failed|cancelled)$/.test(d.workflowStatus)) {
    data.workflowStatus = d.workflowStatus;
  }
  return { ...event, data };
}

// One compact progress label leaves space for routing and identity under Board's 16-label cap:
// `<six counters>[/<native>][;<publishMode>;<itemId>;<qaRounds>;<qaCapped>;<followUpCount>]`.
function encodeMission(m: Mission): string {
  const progress = [m.revision, m.wave, m.maxWaves, m.vmCreatesLeft, m.vmMinutesLeft, m.steeringRevision, ...(m.native ? [m.native] : [])].join("/");
  const extras = [m.publishMode, m.itemId, m.qaRounds, m.qaCapped, m.followUpCount];
  return extras.some((v) => v !== undefined) ? [progress, ...extras].join(";") : progress;
}

export function readMission(labels: Record<string, string>): Mission | undefined {
  if (labels.workflow !== "run-mission" || !labels.mission) return;
  const [progress, publishMode, itemId, qaRounds, qaCapped, followUpCount] = labels.mission.split(";");
  const parts = progress.split("/");
  const [missionRevision, missionWave, missionMaxWaves, vmCreatesLeft, vmMinutesLeft, steeringRevision] = parts.map(Number);
  return snapshot({ native: parts.slice(6).join("/"), publishMode, itemId,
    qaRounds: qaRounds ? Number(qaRounds) : undefined,
    qaCapped: qaCapped ? qaCapped === "true" : undefined,
    followUpCount: followUpCount ? Number(followUpCount) : undefined,
    missionId: labels.mid, missionPhase: labels.mphase, repo: labels.repo,
    missionRevision, missionWave, missionMaxWaves, vmCreatesLeft, vmMinutesLeft, steeringRevision });
}

export function missionPatch(current: Record<string, string>, event: RelayEvent): RootPatch {
  const d = event.data;
  if (d.workflow !== "run-mission") return { set: {}, unset: [] };
  const prev = readMission(current);
  const next = snapshot(d);
  const empty = { set: {}, unset: [] };
  const ended = event.type === "workflow.run_ended" || ["completed", "cancelled", "stopped", "failed"].includes(String(d.workflowStatus));
  if ((current.mid && d.missionId && d.missionId !== current.mid) || (current.repo && d.repo && d.repo !== current.repo)) return empty;
  if (prev && next && next.revision < prev.revision) return empty;
  if (current.mission && !next && (!ended || Date.parse(event.timestamp) < Date.parse(current.updated))) return empty;
  if (isTerminal(current.status) && (!ended || prev && (!next || next.revision <= prev.revision))) return empty;
  if (!ended && current.updated && Date.parse(event.timestamp) < Date.parse(current.updated) &&
    (!next || (prev && next.revision === prev.revision))) return empty;

  const set: Record<string, string> = { workflow: "run-mission", updated: event.timestamp };
  if (repoName(d.repo)) set.repo = d.repo;
  if (slug(d.missionId)) {
    set.mid = d.missionId;
    set.title = "Mission · " + d.missionId;
  }
  if (next) {
    set.mission = encodeMission(next);
    set.mphase = next.phase;
    set.step = next.native && next.phase === "running" ? "Working in T3" : phases[next.phase];
    const { mergeSha, publishedSha, missionSha, prUrl, compareUrl } = publication(d);
    const sha = mergeSha ?? publishedSha ?? missionSha;
    if (sha) set.sha = sha;
    // One link per root keeps a full card at 15 labels. The timeline still has both.
    if (prUrl) set.pr = prUrl;
    else if (compareUrl && !current.pr) set.compare = compareUrl;
  }
  let status: EpicStatus = "running";
  if (d.workflowStatus === "cancelled" || d.outcome === "cancelled") status = "cancelled";
  else if (ended) {
    if (d.outcome && missionSucceeded(d.outcome) && next?.phase === d.outcome && set.sha && d.workflowStatus === "completed") {
      status = successes[d.outcome]!;
      if (d.outcome === "ready-for-owner") set.blocker = "PR ready for owner merge on GitHub.";
    } else if (d.outcome === "qa-p0-blocker") {
      status = "stopped";
      set.blocker = "QA stopped at round 3 with unresolved P0 blocker. Inspect in T3.";
    } else if (next?.native && next.phase === "stopped-with-progress" && set.sha && d.workflowStatus === "stopped") {
      status = "stopped";
      set.blocker = "Candidate saved. Check the remaining criteria in T3 before publishing.";
    } else if (d.outcome === "blocked" || d.outcome === "incomplete" || ["failed", "stopped"].includes(String(d.workflowStatus))) {
      status = "stopped";
      set.blocker = d.outcome === "incomplete" ? "Goal incomplete. Check the final review in T3." : "Mission blocked. Check the run in T3.";
    } else {
      status = "paused";
      set.blocker = "Awaiting the final Mission snapshot.";
    }
  } else if (next?.phase === "paused" || d.workflowStatus === "paused" || event.type === "workflow.run_paused" || event.type === "workflow.needs_input") {
    status = "paused";
    set.blocker = next?.phase === "paused" ? "Mission paused. Resume in T3." : "Check the paused run in T3.";
  }
  set.status = status;
  const unset = current.blocker && !set.blocker ? ["blocker"] : [];
  if (current.compare && set.pr) unset.push("compare");
  for (const key of Object.keys(set)) if (set[key] === current[key]) delete set[key];
  return { set, unset };
}
