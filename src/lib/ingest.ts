import { createHash } from "node:crypto";
import { BoardError, type Board, type MessageView } from "@vercel/board";
import { getWriter } from "./board";
import { channelForProject, defaultChannel, sanitizeChannel } from "./config";
import {
  dataString,
  InvalidRelayEvent,
  parseRelayEvent,
  type RelayEvent,
  type RelayEventData,
} from "./relay-types";
import {
  decodeExec,
  decodeStages,
  encodeExec,
  encodeStages,
  endedStatus,
  extractLinks,
  isTerminal,
  observationForEvent,
  outcomeOk,
  progressFromSteps,
  STAGE_LABELS,
  type EpicStatus,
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

/* ------------------------------------------------------------------------------------------ */
/* Keys, labels, and text                                                                     */
/* ------------------------------------------------------------------------------------------ */

/** An idempotency key: `<prefix>-<id>`, hashed when the id is long or has unusual characters. */
export function idempotencyKey(prefix: "wf" | "th" | "evt", id: string): string {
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

/** JSON safe to put inside a ``` fence: backticks are escaped as ` (still valid JSON). */
export function fencedJson(fence: string, value: unknown): string {
  const json = JSON.stringify(value, null, 2).replace(/`/g, "\\u0060");
  return `\`\`\`${fence}\n${json}\n\`\`\``;
}

function short(text: string | undefined, max: number): string | undefined {
  if (!text) return undefined;
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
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
};

function titleFromData(d: RelayEventData): string | undefined {
  return dataString(d, "title") ?? dataString(d, "runTitle");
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
  if (projectId) return channelForProject(projectId);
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

/** Human-readable markdown for one event, followed by its structured ```t3-event block. */
export function eventMarkdown(event: RelayEvent): string {
  const d = event.data;
  const step = dataString(d, "step") ?? dataString(d, "phase");
  const outcome = dataString(d, "outcome");
  const ok = outcomeOk(outcome);
  const head = [`**${eventTitle(event.type)}**`];
  if (step) head.push(code(step));
  if (outcome) head.push(ok === true ? `✅ ${outcome}` : ok === false ? `❌ ${outcome}` : outcome);
  if (event.type === "workflow.run_ended") head.push(`→ ${endedStatus(d)}`);
  const lines = [head.join(" · ")];

  const body = short(dataString(d, "summary") ?? dataString(d, "message"), 4000);
  if (body) lines.push("", body);
  const reason = short(dataString(d, "reason"), 1000);
  if (reason) lines.push("", `> ${reason.replace(/\n/g, "\n> ")}`);
  if (event.type === "relay.stall" && dataString(d, "stallKind")) lines.push("", `Stall: ${code(dataString(d, "stallKind")!)}`);

  const links = extractLinks(d);
  const refs: string[] = [];
  if (links.pr) refs.push(`[PR${links.prNumber ? ` #${links.prNumber}` : ""}](${links.pr})`);
  if (links.preview) refs.push(`[Preview](${links.preview})`);
  if (links.mergeSha) refs.push(`merged ${code(links.mergeSha.slice(0, 12))}`);
  else if (links.sha) refs.push(`head ${code(links.sha.slice(0, 12))}`);
  if (refs.length) lines.push("", refs.join(" · "));

  lines.push(
    "",
    fencedJson(EVENT_FENCE, {
      eventId: event.eventId,
      type: event.type,
      timestamp: event.timestamp,
      machine: event.machine,
      data: d,
    }),
  );
  return lines.join("\n");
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
  if (wfStatus === "completed" || wfStatus === "stopped" || wfStatus === "cancelled" || wfStatus === "canceled") {
    return endedStatus({ outcome: dataString(d, "outcome") ?? wfStatus, merged: d.merged, mergeSha: d.mergeSha });
  }
  return undefined;
}

/**
 * How one event changes a root's labels, given the labels it has now. Out-of-order safe:
 * `updated` holds the newest event timestamp seen, and status/step only move for events at or
 * after it. Terminal statuses (merged/completed/stopped/cancelled) are never reverted on epics.
 */
export function rootPatch(
  current: Record<string, string>,
  event: RelayEvent,
  kind: "epic" | "thread",
  context?: { rootChannel?: string; targetChannel?: string },
): RootPatch {
  const set: Record<string, string> = {};
  const unset: string[] = [];
  const d = event.data;
  const ts = event.timestamp;
  const isNewer = !current.updated || Date.parse(ts) >= Date.parse(current.updated);
  if (isNewer) set.updated = ts;

  const currentStatus = current.status as EpicStatus | undefined;
  let status: EpicStatus | undefined;

  if (kind === "epic") {
    const locked = isTerminal(currentStatus);
    if (event.type === "workflow.run_ended") {
      if (!locked || isNewer) status = endedStatus(d);
    } else if (event.type === "workflow.state_synced") {
      const synced = statusFromWorkflowSync(d);
      if (synced) {
        if (!locked) status = synced;
        else if (currentStatus === "completed" && synced === "merged") status = "merged";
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

  if (status && status !== currentStatus) set.status = status;
  if (status === "paused") set.blocker = blockerFor(event);
  else if (status === "stopped" || status === "cancelled") {
    const reason = labelValue(dataString(d, "reason"));
    if (reason) set.blocker = reason;
    else if (current.blocker) unset.push("blocker");
  } else if (status && current.blocker) unset.push("blocker");

  // Step progress: if the event carries T3's authoritative `steps` list, compute directly from it;
  // otherwise fold individual step observations incrementally.
  const stepsSnapshot = parseStepsSnapshot(d);
  const snapProgress = stepsSnapshot ? progressFromSteps(stepsSnapshot) : null;
  if (snapProgress) {
    const encoded = encodeStages(snapProgress.rounds);
    if (encoded && encoded !== current.stages) set.stages = encoded;
    if (isNewer || !current.stage) {
      if (snapProgress.step) set.step = labelValue(snapProgress.step, 64)!;
      if (snapProgress.stage) {
        const okSuffix = snapProgress.stepOk === true ? ":1" : snapProgress.stepOk === false ? ":0" : "";
        set.stage = `${snapProgress.stage}${okSuffix}`;
      }
    }
  } else {
    const obs = observationForEvent(event);
    if (obs) {
      const rounds = decodeStages(current.stages);
      if (event.type === "thread.run_settled") rounds[obs.stage] = (rounds[obs.stage] ?? 0) + 1;
      else rounds[obs.stage] = Math.max(rounds[obs.stage] ?? 0, 1);
      const encoded = encodeStages(rounds);
      if (encoded !== current.stages) set.stages = encoded;
      if (isNewer) {
        const stepName =
          labelValue(dataString(d, "step") ?? dataString(d, "phase"), 64) ??
          (obs.stage === "ci" ? "pr-watch" : obs.stage === "ship" ? "ship" : STAGE_LABELS[obs.stage].toLowerCase());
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

  for (const key of unset) delete set[key];
  return { set, unset: [...new Set(unset)].filter((k) => current[k] !== undefined) };
}

/* ------------------------------------------------------------------------------------------ */
/* Board writes                                                                                */
/* ------------------------------------------------------------------------------------------ */

function isNotFound(error: unknown): boolean {
  return error instanceof BoardError && (error.code === "post_not_found" || error.status === 404);
}

async function findPosted(writer: Board, key: string): Promise<MessageView | null> {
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

function rootText(event: RelayEvent, group: Grouping, embedEvent: boolean): string {
  const d = event.data;
  const title =
    titleFromData(d) ??
    (group.kind === "epic" ? `Workflow ${dataString(d, "workflow") ?? "run"}` : `Thread ${group.groupId.slice(0, 12)}`);
  const meta: string[] = [];
  if (group.kind === "epic") {
    if (dataString(d, "workflow")) meta.push(`workflow ${code(dataString(d, "workflow")!)}`);
    meta.push(`run ${code(group.groupId)}`);
  } else {
    meta.push(`thread ${code(group.groupId)}`);
  }
  if (dataString(d, "projectId")) meta.push(`project ${code(dataString(d, "projectId")!)}`);
  meta.push(`via ${code(event.machine)}`);
  const header = `### ${title.replace(/\n/g, " ")}\n\n${meta.join(" · ")}`;
  if (embedEvent) return `${header}\n\n${eventMarkdown(event)}`;
  return `${header}\n\n${fencedJson(ROOT_FENCE, {
    kind: group.kind,
    groupId: group.groupId,
    projectId: dataString(d, "projectId") ?? null,
    workflow: dataString(d, "workflow") ?? null,
    createdBy: event.eventId,
  })}`;
}

const QUIET_WORKFLOWS = new Set(["save-queue"]);
const ALERT_STATUSES = new Set(["paused", "stopped", "failed", "error"]);

async function ingestOne(team: Board, event: RelayEvent, options: IngestOptions): Promise<IngestResult> {
  const base = { eventId: event.eventId, type: event.type };
  if (event.type === "relay.tick") return { ...base, status: "ignored", reason: "heartbeat" };

  const wfName = dataString(event.data, "workflow");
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

  const already = await findPosted(writer, evtKey);
  if (already) {
    // Self-heal root labels only for idempotent state_synced snapshots or un-patched roots
    // (never re-increment incremental thread.run_settled round counts on normal retries).
    const rootId = already.re ?? already.id;
    const rootMsg = already.re ? await findPosted(writer, group.rootKey) : already;
    if (rootMsg) {
      const current = await freshLabels(writer, rootMsg);
      if (event.type === "workflow.state_synced" || !current.updated) {
        const patch = rootPatch(current, event, group.kind, { rootChannel: rootMsg.channel, targetChannel: group.channel });
        if (Object.keys(patch.set).length > 0 || patch.unset.length > 0) {
          await writer.label(rootId, {
            ...(Object.keys(patch.set).length ? { set: patch.set } : {}),
            ...(patch.unset.length ? { unset: patch.unset } : {}),
          });
        }
      }
    }
    return { ...base, status: "duplicate", channel: already.channel, rootKey: group.rootKey, rootId, messageId: already.id };
  }

  let root = await findPosted(writer, group.rootKey);
  const startsRoot = group.kind === "epic" && event.type === "workflow.run_started";

  if (!root) {
    const patch = rootPatch({}, event, group.kind);
    const labels: Record<string, string> = {
      kind: group.kind,
      ...(group.kind === "epic" ? { run: labelValue(group.groupId, 128)! } : { thread: labelValue(group.groupId, 128)! }),
      status: "running",
      ...(startsRoot ? patch.set : {}),
    };
    root = await writer.post(group.channel, { text: rootText(event, group, startsRoot), labels, id: group.rootKey });
    // Our post made the root only if its text embeds our eventId (a concurrent delivery may have won).
    if (startsRoot && root.text.includes(`"eventId": ${JSON.stringify(event.eventId)}`)) {
      return { ...base, status: "created", channel: root.channel, rootKey: group.rootKey, rootId: root.id, messageId: root.id };
    }
  } else if (startsRoot && root.text.includes(`"eventId": ${JSON.stringify(event.eventId)}`)) {
    return { ...base, status: "duplicate", channel: root.channel, rootKey: group.rootKey, rootId: root.id, messageId: root.id };
  }

  const current = await freshLabels(writer, root);
  const reply = await writer.reply(root.id, { text: eventMarkdown(event), id: evtKey });
  const patch = rootPatch(current, event, group.kind, { rootChannel: root.channel, targetChannel: group.channel });
  if (Object.keys(patch.set).length > 0 || patch.unset.length > 0) {
    await writer.label(root.id, {
      ...(Object.keys(patch.set).length ? { set: patch.set } : {}),
      ...(patch.unset.length ? { unset: patch.unset } : {}),
    });
  }
  return { ...base, status: "appended", channel: root.channel, rootKey: group.rootKey, rootId: root.id, messageId: reply.id };
}

/**
 * Ingests one envelope (or a `relay.batch` of them, in order). Never throws for a bad child
 * event: it's reported as `invalid` and the rest still land. Board errors do throw, so the
 * relay retries the delivery (every write is idempotent).
 */
export async function ingestEvent(team: Board, raw: unknown, options: IngestOptions = {}): Promise<IngestResult[]> {
  let event: RelayEvent;
  try {
    event = parseRelayEvent(raw);
  } catch (error) {
    if (error instanceof InvalidRelayEvent) return [{ status: "invalid", reason: error.message }];
    throw error;
  }

  if (event.type === "relay.batch") {
    const children = Array.isArray((event.data as RelayEventData).events) ? ((event.data as RelayEventData).events as unknown[]) : [];
    const results: IngestResult[] = [];
    for (const child of children) {
      if (child && typeof child === "object" && (child as { type?: unknown }).type === "relay.batch") {
        results.push({ status: "ignored", reason: "nested relay.batch" });
        continue;
      }
      results.push(...(await ingestEvent(team, child, options)));
    }
    return results;
  }
  return [await ingestOne(team, event, options)];
}
