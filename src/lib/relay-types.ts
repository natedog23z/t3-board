/**
 * The envelope t3-relay's WebhookForwarder POSTs (see t3-relay/src/webhook.ts), and the
 * loosely-typed `data` fields its events are known to carry.
 */
export interface OutboundRelayEvent {
  readonly source: "t3-relay";
  readonly machine: string;
  readonly eventId: string;
  readonly type: string;
  readonly timestamp: string;
  readonly data: unknown;
}

/** Known `data` fields. Every one is optional: the relay sends what it has. */
export interface RelayEventData {
  projectId?: string;
  threadId?: string;
  parentThreadId?: string;
  workflowRunId?: string;
  parentWorkflowRunId?: string;
  workflow?: string;
  missionId?: string;
  missionPhase?: string;
  missionRevision?: number;
  missionWave?: number;
  missionMaxWaves?: number;
  vmCreatesLeft?: number;
  vmMinutesLeft?: number;
  steeringRevision?: number;
  missionSha?: string;
  native?: string;
  publishMode?: string;
  itemId?: string;
  qaRounds?: number;
  qaCapped?: boolean;
  followUpCount?: number;
  title?: string;
  step?: string;
  phase?: string;
  outcome?: string;
  reason?: string;
  prUrl?: string;
  prNumber?: number | string;
  previewUrl?: string;
  headSha?: string;
  mergeSha?: string;
  publishedSha?: string;
  compareUrl?: string;
  merged?: boolean;
  stallKind?: string;
  lastActivityAt?: string;
  affectedEventTypes?: string[];
  summary?: string;
  message?: string;
  events?: unknown[];
  [key: string]: unknown;
}

export interface RelayEvent {
  source: string;
  machine: string;
  eventId: string;
  type: string;
  timestamp: string;
  data: RelayEventData;
}

export const WORKFLOW_EVENT_TYPES = [
  "workflow.run_started",
  "workflow.run_paused",
  "workflow.run_resumed",
  "workflow.needs_input",
  "workflow.run_ended",
] as const;

export const THREAD_EVENT_TYPES = ["thread.run_settled", "thread.needs_input", "pr.watch_wake"] as const;

export const META_EVENT_TYPES = ["relay.stall", "relay.gap", "relay.batch"] as const;

function str(value: unknown): string | undefined {
  if (typeof value === "string") {
    const trimmed = value.trim();
    return trimmed === "" ? undefined : trimmed;
  }
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  return undefined;
}

/** Normalizes `data`: trims strings, drops empties, keeps unknown keys as-is. */
export function normalizeData(raw: unknown): RelayEventData {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return {};
  const out: RelayEventData = {};
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (value === undefined || value === null) continue;
    if (typeof value === "string") {
      const s = str(value);
      if (s !== undefined) out[key] = s;
    } else {
      out[key] = value;
    }
  }
  return out;
}

export class InvalidRelayEvent extends Error {}

/** Parses one envelope. Throws InvalidRelayEvent when `eventId` or `type` is missing. */
export function parseRelayEvent(raw: unknown): RelayEvent {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    throw new InvalidRelayEvent("event must be a JSON object");
  }
  const obj = raw as Record<string, unknown>;
  const eventId = str(obj.eventId);
  const type = str(obj.type);
  if (!eventId) throw new InvalidRelayEvent("event is missing eventId");
  if (!type) throw new InvalidRelayEvent("event is missing type");
  const timestamp = str(obj.timestamp);
  return {
    source: str(obj.source) ?? "t3-relay",
    machine: str(obj.machine) ?? "unknown",
    eventId,
    type,
    timestamp: timestamp && !Number.isNaN(Date.parse(timestamp)) ? timestamp : new Date().toISOString(),
    data: normalizeData(obj.data),
  };
}

export function dataString(data: RelayEventData, key: keyof RelayEventData): string | undefined {
  return str(data[key]);
}
