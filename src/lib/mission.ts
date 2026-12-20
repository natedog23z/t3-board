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
} as const;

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
}

const count = (n: unknown): n is number => typeof n === "number" && Number.isSafeInteger(n) && n >= 0;
const slug = (s: unknown): s is string => typeof s === "string" && /^[a-z][a-z0-9-]{0,39}$/.test(s);
const repoName = (s: unknown): s is string => typeof s === "string" && /^[\w-]{1,39}\/[\w.-]{1,100}$/.test(s);
const phaseName = (s: unknown): s is Mission["phase"] => typeof s === "string" && Object.hasOwn(phases, s);

function snapshot(d: RelayEventData): Mission | undefined {
  const { missionId: id, missionPhase: phase, missionRevision: revision, missionWave: wave,
    missionMaxWaves: maxWaves, vmCreatesLeft, vmMinutesLeft, steeringRevision } = d;
  if (!slug(id) || !phaseName(phase) || !count(revision) || !count(wave) || !count(maxWaves) ||
    !maxWaves || wave > maxWaves || !count(vmCreatesLeft) || !count(vmMinutesLeft) || !count(steeringRevision)) return;
  const native = typeof d.native === "string" && /^(plan|code|hill|qa|idle)\/\d{1,6}\/\d{1,6}\/(none|cleanup|blocked|wake|retry|failed)\/[01]\/\d$/.test(d.native) ? d.native : undefined;
  return { native, id, phase, revision, wave, maxWaves, vmCreatesLeft, vmMinutesLeft, steeringRevision,
    repo: repoName(d.repo) ? d.repo : undefined };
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
    data.summary = `${m.native ? "Attempt" : "Wave"} ${m.wave} of ${m.maxWaves} · Revision ${m.revision}`;
    if (typeof d.missionSha === "string" && /^[a-f0-9]{40}$/.test(d.missionSha)) data.missionSha = d.missionSha;
  }
  if (typeof d.outcome === "string" && ["complete", "incomplete", "blocked", "cancelled", "stopped-with-progress"].includes(d.outcome)) data.outcome = d.outcome;
  if (typeof d.workflowStatus === "string" && /^(running|waiting|paused|completed|stopped|failed|cancelled)$/.test(d.workflowStatus)) {
    data.workflowStatus = d.workflowStatus;
  }
  return { ...event, data };
}

// One compact progress label leaves space for routing and identity under Board's 16-label cap.
export function readMission(labels: Record<string, string>): Mission | undefined {
  if (labels.workflow !== "run-mission" || !labels.mission) return;
  const [missionRevision, missionWave, missionMaxWaves, vmCreatesLeft, vmMinutesLeft, steeringRevision] =
    labels.mission.split("/").map(Number);
  return snapshot({ native: labels.mission.split("/").slice(6).join("/"), missionId: labels.mid, missionPhase: labels.mphase, repo: labels.repo,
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
    set.mission = [next.revision, next.wave, next.maxWaves, next.vmCreatesLeft, next.vmMinutesLeft, next.steeringRevision].join("/");
    if (next.native) set.mission += "/" + next.native;
    set.mphase = next.phase;
    set.step = next.native && next.phase === "running" ? "Working in T3" : phases[next.phase];
    if (typeof d.missionSha === "string" && /^[a-f0-9]{40}$/.test(d.missionSha)) set.sha = d.missionSha;
  }
  let status: EpicStatus = "running";
  if (d.workflowStatus === "cancelled" || d.outcome === "cancelled") status = "cancelled";
  else if (ended) {
    if (d.outcome === "complete" && next?.phase === "complete" && set.sha && d.workflowStatus === "completed") status = "completed";
    else if (next?.native && next.phase === "stopped-with-progress" && set.sha && d.workflowStatus === "stopped") {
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
  for (const key of Object.keys(set)) if (set[key] === current[key]) delete set[key];
  return { set, unset };
}

export type MissionAction = "pause" | "steer" | "resume" | "stop";

export function controlRequest(m: Mission, action: MissionAction, requestId: string, text = "") {
  if (m.native || !m.repo || (action === "steer" && (!text.trim() || text.length > 2000 || m.wave >= m.maxWaves))) return;
  return { repo: m.repo, missionId: m.id, action, expectedRevision: m.revision, requestId,
    ...(action === "steer" ? { text: text.trim() } : {}) };
}
