import type { Board, ChannelView, MessageView, ThreadSummaryView } from "@vercel/board";
import { missionSucceeded, readMission, type Mission } from "./mission";
import {
  parseSwarmMessage,
  parseSwarmReviews,
  parseSwarmWorkers,
  readSwarmPilot,
  SWARM_BOARD_MESSAGE_TYPE,
  SWARM_PILOT_WORKFLOW,
  swarmPilotSucceeded,
  type SwarmBoardMessage,
  type SwarmPilotSummary,
  type SwarmWorker,
} from "./swarm-pilot";
import { isSwarmHandle, podHandle } from "./swarm-group";
import { EVENT_FENCE, ROOT_FENCE, eventTitle, parseFence } from "./ingest";
import {
  decodeExec,
  deriveProgress,
  detectPipeline,
  extractLinks,
  ACTIVE_STATUSES,
  SHIPPED_STATUSES,
  normalizeStatus,
  observationForEvent,
  observationsFromLabels,
  outcomeOk,
  pipelineFromLabels,
  stageForStep,
  type EpicStatus,
  type Pipeline,
  type RuntimeKind,
  type StageProgress,
} from "./steps";

export { parseFence };

export type StatusFilter = "active" | "shipped" | "all";

export interface EpicSummary {
  id: string;
  channel: string;
  kind: "epic" | "thread";
  title: string;
  status: EpicStatus;
  /** Which stage pipeline `progress` follows (run-epic's six stages or a SWARM wave's five). */
  pipeline: Pipeline;
  goalProgress?: string;
  mission?: Mission;
  swarmPilot?: SwarmPilotSummary;
  /** The multiplayer group this Pilot SWARM pod belongs to, and whose pod it is. */
  swarmGroup?: string;
  swarmHandle?: string;
  workflow?: string;
  runId?: string;
  threadId?: string;
  step?: string;
  blocker?: string;
  pr?: string;
  prNumber?: string;
  preview?: string;
  /** GitHub compare URL: from the root for a Mission, else from the timeline (SWARM, detail only). */
  compare?: string;
  sha?: string;
  machine?: string;
  model?: string;
  where?: string;
  whereKind?: RuntimeKind;
  startedAt: string;
  updatedAt: string;
  events: number;
  progress: StageProgress[];
}

export interface StepRecord {
  name: string;
  status: string;
  kind?: string;
  model?: string;
  provider?: string;
  where?: string;
  whereKind?: RuntimeKind;
  sandboxId?: string;
  startedAt?: string;
  endedAt?: string;
}

export interface TimelineEntry {
  id: string;
  at: string;
  type: string;
  title: string;
  step?: string;
  stage?: string;
  outcome?: string;
  ok?: boolean;
  summary?: string;
  reason?: string;
  pr?: string;
  prNumber?: string;
  preview?: string;
  sha?: string;
  mergeSha?: string;
  publishedSha?: string;
  compare?: string;
  machine?: string;
  model?: string;
  where?: string;
  whereKind?: RuntimeKind;
  sandboxId?: string;
  /** Markdown as posted, without the structured block (for events the parser doesn't know). */
  text: string;
}

export interface EpicDetail extends EpicSummary {
  timeline: TimelineEntry[];
  steps?: StepRecord[];
  /** How many meaningful steps the stored snapshot pruned to fit the board's message cap. */
  stepsPruned?: number;
  sandboxId?: string;
  /** SHA published on trunk. */
  publishedSha?: string;
  /** Redacted peer-to-peer Swarm Board messages, oldest first. */
  swarmMessages?: SwarmBoardMessage[];
  /** Latest worker roster snapshot for a Pilot SWARM. */
  swarmWorkers?: SwarmWorker[];
  /** Latest cold QA verdicts for a Pilot SWARM. */
  swarmReviews?: Record<string, string>;
}

function stripFences(text: string): string {
  return text
    .replace(new RegExp("```(?:" + EVENT_FENCE + "|" + ROOT_FENCE + ")\\n[\\s\\S]*?\\n```", "g"), "")
    .trim();
}

const QUIET_UI_WORKFLOWS = new Set(["save-queue"]);

function isEpicRoot(message: MessageView): boolean {
  if (message.re || (message.labels.kind !== "epic" && message.labels.kind !== "thread")) return false;
  if (message.labels.workflow && QUIET_UI_WORKFLOWS.has(message.labels.workflow)) {
    return message.labels.status === "paused" || message.labels.status === "stopped";
  }
  return true;
}

/** The handle the server stamped on the pod's root, else the one its pod ID ends with. */
function podOwner(message: MessageView, group: string): string {
  const event = parseFence(message.text, EVENT_FENCE)?.data as Record<string, unknown> | undefined;
  const stamped = event?.ownerHandle ?? parseFence(message.text, ROOT_FENCE)?.ownerHandle;
  return isSwarmHandle(stamped) ? stamped : (podHandle(group, message.labels.pid ?? group, "lead") ?? "pod");
}

export function summarize(message: MessageView, replies: number): EpicSummary {
  const l = message.labels;
  const status = normalizeStatus(l.status);
  const kind = l.kind === "thread" ? "thread" : "epic";
  const firstLine = /^###\s+(.+)$/m.exec(message.text)?.[1]?.trim();
  const prNumber = l.prnum ?? (l.pr ? /\/pull\/(\d+)/.exec(l.pr)?.[1] : undefined);
  const machine = l.machine ?? /via `([^`]+)`/.exec(message.text)?.[1];
  const exec = decodeExec(l.exec);
  const pipeline = pipelineFromLabels(l);
  return {
    id: message.id,
    channel: l.chan || message.channel,
    kind,
    title: l.title || firstLine || (kind === "epic" ? "Workflow run" : "Thread"),
    status,
    pipeline,
    workflow: l.workflow,
    goalProgress: l.goal,
    mission: readMission(l),
    swarmPilot: readSwarmPilot(l),
    ...(l.sg && l.workflow === SWARM_PILOT_WORKFLOW ? { swarmGroup: l.sg, swarmHandle: podOwner(message, l.sg) } : {}),
    runId: l.run,
    threadId: l.thread,
    step: l.step,
    blocker: l.blocker,
    pr: l.pr,
    prNumber,
    preview: l.preview,
    compare: l.compare,
    sha: l.sha,
    machine,
    model: exec.model,
    where: exec.where,
    whereKind: exec.whereKind,
    startedAt: l.started || message.createdAt,
    updatedAt: l.updated || message.editedAt || message.createdAt,
    // The root counts as one event when it embedded the run_started.
    events: replies + (message.text.includes("```" + EVENT_FENCE) ? 1 : 0),
    progress: deriveProgress(observationsFromLabels(l, pipeline), status, pipeline),
  };
}

export function matchesStatus(status: EpicStatus, filter: StatusFilter): boolean {
  if (filter === "active") return ACTIVE_STATUSES.includes(status);
  if (filter === "shipped") return SHIPPED_STATUSES.includes(status);
  return true;
}

/** Every channel, across pages. */
export async function listChannels(team: Board): Promise<string[]> {
  const paths: string[] = [];
  let after: string | undefined;
  for (let page = 0; page < 50; page++) {
    const result = await team.channels({ limit: 200, ...(after ? { after } : {}) });
    paths.push(...result.channels.map((ch: ChannelView) => ch.path));
    if (!result.next) break;
    after = result.next;
  }
  return paths;
}

/**
 * Epics across channels. Vercel's hosted board answers `threads()` with no channel with 501
 * not_supported, so this lists channels and reads each one's threads in parallel.
 */
export async function listEpics(
  team: Board,
  options: { channel?: string; status?: StatusFilter; limit?: number } = {},
): Promise<{ epics: EpicSummary[]; channels: { path: string; count: number; active: number }[] }> {
  const limit = Math.min(Math.max(options.limit ?? 60, 1), 200);
  const all = await listChannels(team);
  const pages = await Promise.all(
    all.map(async (path) => {
      try {
        const page = await team.threads({ channel: path, limit });
        return page.threads;
      } catch (error) {
        console.warn(`[t3-board] reading channel ${path} failed:`, (error as Error).message);
        return [] as ThreadSummaryView[];
      }
    }),
  );

  const epics = pages
    .flat()
    .filter((t) => isEpicRoot(t.message))
    .map((t) => summarize(t.message, t.replies));

  const counts = new Map<string, { count: number; active: number }>();
  for (const epic of epics) {
    const entry = counts.get(epic.channel) ?? { count: 0, active: 0 };
    entry.count += 1;
    if (ACTIVE_STATUSES.includes(epic.status)) entry.active += 1;
    counts.set(epic.channel, entry);
  }

  const status = options.status ?? "active";
  const filtered = epics
    .filter((e) => (!options.channel || e.channel === options.channel) && matchesStatus(e.status, status))
    .sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt))
    .slice(0, limit);

  return {
    epics: filtered,
    channels: [...counts.entries()]
      .map(([path, c]) => ({ path, ...c }))
      .sort((a, b) => b.active - a.active || b.count - a.count || a.path.localeCompare(b.path)),
  };
}

function str(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() !== "" ? value : undefined;
}

export function timelineEntry(message: MessageView): TimelineEntry | null {
  const block = parseFence(message.text, EVENT_FENCE);
  if (!block) return null;
  const type = str(block.type) ?? "event";
  const data = (block.data && typeof block.data === "object" ? block.data : {}) as Record<string, unknown>;
  const links = extractLinks(data);
  const outcome = str(data.outcome);
  const obs = observationForEvent({ type, data }, detectPipeline({ workflow: str(data.workflow), step: str(data.step) ?? str(data.phase) }));
  const rawKind = str(data.whereKind);
  const whereKind: RuntimeKind | undefined =
    rawKind === "cloud" || rawKind === "remote" || rawKind === "local" ? rawKind : undefined;
  return {
    id: message.id,
    at: str(block.timestamp) ?? message.createdAt,
    type,
    title: eventTitle(type),
    step: str(data.step) ?? str(data.phase),
    stage: obs?.stage,
    outcome,
    ok:
      data.workflow === "run-mission" && outcome
        ? missionSucceeded(outcome)
        : data.workflow === SWARM_PILOT_WORKFLOW && outcome
          ? swarmPilotSucceeded(outcome)
          : outcomeOk(outcome),
    summary: str(data.summary) ?? str(data.message),
    reason: str(data.reason),
    pr: links.pr,
    prNumber: links.prNumber,
    preview: links.preview,
    sha: links.headSha ?? links.sha,
    mergeSha: links.mergeSha,
    publishedSha: links.publishedSha,
    compare: links.compare,
    machine: str(block.machine),
    model: str(data.model),
    where: str(data.where),
    whereKind,
    sandboxId: str(data.sandboxId),
    text: stripFences(message.text),
  };
}

function parseStepRecords(data: Record<string, unknown>, pipeline: Pipeline): StepRecord[] | undefined {
  if (!Array.isArray(data.steps)) return undefined;
  const out: StepRecord[] = [];
  for (const item of data.steps) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const rec = item as Record<string, unknown>;
    const name = str(rec.name);
    const status = str(rec.status);
    if (!name || !status) continue;
    const kind = str(rec.kind);
    // Keep meaningful workflow steps (agent steps or steps matching the pipeline's stages).
    if (/^(snapshot\/|@pool:)/i.test(name)) continue;
    if (kind !== "agent" && !stageForStep(name, pipeline)) continue;
    const rk = str(rec.whereKind);
    const whereKind: RuntimeKind | undefined = rk === "cloud" || rk === "remote" || rk === "local" ? rk : undefined;
    out.push({
      name,
      status,
      ...(kind ? { kind } : {}),
      ...(str(rec.model) ? { model: str(rec.model) } : {}),
      ...(str(rec.provider) ? { provider: str(rec.provider) } : {}),
      ...(str(rec.where) ? { where: str(rec.where) } : {}),
      ...(whereKind ? { whereKind } : {}),
      ...(str(rec.sandboxId) ? { sandboxId: str(rec.sandboxId) } : {}),
      ...(str(rec.startedAt) ? { startedAt: str(rec.startedAt) } : {}),
      ...(str(rec.endedAt) ? { endedAt: str(rec.endedAt) } : {}),
    });
  }
  return out.length > 0 ? out : undefined;
}

/** One epic with its whole timeline, oldest first (by event timestamp, so late deliveries sort in). */
export async function getEpicDetail(team: Board, id: string): Promise<EpicDetail | null> {
  const view = await team.thread(id, { limit: 500 });
  if (!isEpicRoot(view.message)) return null;
  const liveReplies = view.replies.filter((m) => !m.deleted);
  const allMessages = [view.message, ...liveReplies].filter((m) => !m.deleted);
  const entries = allMessages
    .map(timelineEntry)
    .filter((e): e is TimelineEntry => e !== null && e.type !== SWARM_BOARD_MESSAGE_TYPE)
    .sort((a, b) => Date.parse(a.at) - Date.parse(b.at));

  // Extract latest authoritative steps[] snapshot, Swarm Board messages & worker roster.
  const summary = summarize(view.message, liveReplies.length);
  let steps: StepRecord[] | undefined;
  let stepsPruned: number | undefined;
  let startedAt: string | undefined;
  let sandboxId: string | undefined;
  let swarmWorkers: SwarmWorker[] | undefined;
  let swarmReviews: Record<string, string> | undefined;
  const swarmBySeq = new Map<number, SwarmBoardMessage>();
  for (let i = allMessages.length - 1; i >= 0; i--) {
    const block = parseFence(allMessages[i]!.text, EVENT_FENCE);
    const data = block && block.data && typeof block.data === "object" ? (block.data as Record<string, unknown>) : null;
    if (!data) continue;
    if (block?.type === SWARM_BOARD_MESSAGE_TYPE) {
      const msg = parseSwarmMessage(data, str(block.timestamp) ?? allMessages[i]!.createdAt);
      if (msg && !swarmBySeq.has(msg.seq)) swarmBySeq.set(msg.seq, msg);
      continue;
    }
    if (!steps) {
      steps = parseStepRecords(data, summary.pipeline);
      if (steps && typeof data.stepsPruned === "number" && data.stepsPruned > 0) stepsPruned = data.stepsPruned;
    }
    if (!startedAt) startedAt = str(data.startedAt);
    if (!sandboxId) sandboxId = str(data.sandboxId);
    if (!swarmWorkers) swarmWorkers = parseSwarmWorkers(data.workers);
    if (!swarmReviews) swarmReviews = parseSwarmReviews(data.reviews);
  }
  const swarmMessages = swarmBySeq.size > 0 ? [...swarmBySeq.values()].sort((a, b) => a.seq - b.seq) : undefined;
  let compare: string | undefined;
  let publishedSha: string | undefined;
  for (const entry of entries) {
    if (entry.compare) compare = entry.compare;
    if (entry.publishedSha) publishedSha = entry.publishedSha;
  }

  return {
    ...summary,
    ...(startedAt ? { startedAt } : {}),
    ...(steps ? { steps } : {}),
    ...(stepsPruned ? { stepsPruned } : {}),
    ...(sandboxId ? { sandboxId } : {}),
    ...(compare ? { compare } : {}),
    ...(publishedSha ? { publishedSha } : {}),
    ...(swarmMessages ? { swarmMessages } : {}),
    ...(swarmWorkers ? { swarmWorkers } : {}),
    ...(swarmReviews ? { swarmReviews } : {}),
    timeline: entries,
  };
}
