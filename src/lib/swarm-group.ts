import type { RelayEventData } from "./relay-types";

/**
 * Federated Pilot SWARM pods: identity, the immutable group charter, and who may write what.
 * Pure (no Board access, no node imports) so the ingest path, the feed and the UI share it.
 */

/** Body prefix of the Lead's replaceable living brief, the one message allowed past 800 bytes. */
export const DIGEST_PREFIX = "[digest]";

const GROUP_RE = /^[a-z][a-z0-9-]{1,27}$/;
const HANDLE_RE = /^[a-z][a-z0-9]{0,9}$/;

export const isSwarmGroup = (v: unknown): v is string => typeof v === "string" && GROUP_RE.test(v);
export const isSwarmHandle = (v: unknown): v is string => typeof v === "string" && HANDLE_RE.test(v);

/** A grouped write or read the caller may not make. The route answers with `status`. */
export class SwarmAccessError extends Error {
  constructor(
    readonly status: 400 | 403 | 404 | 413,
    message: string,
  ) {
    super(message);
  }
}

/* ------------------------------------------------------------------------------------------ */
/* Pods                                                                                        */
/* ------------------------------------------------------------------------------------------ */

export interface SwarmPodWrite {
  group: string;
  ownerHandle: string;
  lead: boolean;
}

/**
 * Exact write isolation, the part that needs no Board read: a token may write its group's Lead pod
 * (`<group>`, subject to the charter's leadHandle) or its own Guest pod (`<group>-<handle>`), and
 * nothing else. Null for events that aren't grouped. Lead IDs may contain hyphens, so this
 * compares whole IDs and never suffixes.
 */
export function swarmPodWrite(data: RelayEventData, ownerHandle: string | undefined): SwarmPodWrite | null {
  if (data.workflow !== "swarm-pilot" || data.swarmGroup === undefined) return null;
  if (!ownerHandle) throw new SwarmAccessError(403, "team token required");
  const group = data.swarmGroup;
  if (!isSwarmGroup(group)) throw new SwarmAccessError(400, "invalid swarmGroup");
  const lead = data.pilotId === group;
  if (!lead && data.pilotId !== `${group}-${ownerHandle}`) {
    throw new SwarmAccessError(403, `${ownerHandle} may not write this pod in swarm group ${group}`);
  }
  // The run ID picks the thread that gets written, so it has to name the same pod.
  if (data.workflowRunId !== `swarm-pilot:${data.pilotId as string}`) {
    throw new SwarmAccessError(403, "workflowRunId does not match pilotId");
  }
  return { group, ownerHandle, lead };
}

/** Whose pod `podId` is, or undefined when it isn't one of the group's. */
export function podHandle(group: string, podId: string, leadHandle: string): string | undefined {
  if (podId === group) return leadHandle;
  const handle = podId.startsWith(`${group}-`) ? podId.slice(group.length + 1) : undefined;
  return isSwarmHandle(handle) ? handle : undefined;
}

/* ------------------------------------------------------------------------------------------ */
/* Charter                                                                                     */
/* ------------------------------------------------------------------------------------------ */

/** The Lead's card without its host-local fields. Written once; `leadHandle` and `channel` are the server's. */
export interface SwarmCharter {
  id: string;
  leadHandle: string;
  channel: string;
  repo: string;
  start: string;
  [key: string]: unknown;
}

type Check = (v: unknown) => boolean;
const text: Check = (v) => typeof v === "string";
const flag: Check = (v) => typeof v === "boolean";
const finite: Check = (v) => typeof v === "number" && Number.isFinite(v);
const texts: Check = (v) => Array.isArray(v) && v.every(text);
const sha: Check = (v) => typeof v === "string" && /^[a-f0-9]{40}$/.test(v);

const OBJECTIVE_FIELDS: Record<string, Check> = {
  slug: text,
  baseline: finite,
  direction: (v) => v === "higher" || v === "lower",
  unit: text,
  command: text,
  samples: finite,
  aggregation: text,
  tolerance: finite,
};

const CHARTER_FIELDS: Record<string, Check> = {
  repo: (v) => typeof v === "string" && /^[\w-]{1,39}\/[\w.-]{1,100}$/.test(v),
  branch: text,
  start: sha,
  bootRef: text,
  topology: (v) => v === "competitive" || v === "partitioned",
  touchesUi: flag,
  goal: text,
  exclusions: text,
  criteria: texts,
  scope: texts,
  allowHarnessEdits: flag,
  vmSize: text,
  verifyLocation: text,
  verifyBaselineOnBoat: flag,
  deadline: (v) => typeof v === "string" && !Number.isNaN(Date.parse(v)),
};

function pick(raw: Record<string, unknown>, fields: Record<string, Check>, path: string): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, ok] of Object.entries(fields)) {
    const value = raw[key];
    if (value === undefined || value === null) continue;
    if (!ok(value)) throw new SwarmAccessError(403, `swarmCharter is invalid: ${path}${key}`);
    out[key] = value;
  }
  return out;
}

const record = (v: unknown): v is Record<string, unknown> => Boolean(v) && typeof v === "object" && !Array.isArray(v);

/**
 * The shareable part of a Lead's card. Unknown fields (host paths, project IDs, models) are dropped;
 * a known field of the wrong shape throws, because a charter can't be corrected once it's posted.
 */
export function cleanCharter(raw: unknown, group: string): Record<string, unknown> {
  if (!record(raw)) throw new SwarmAccessError(403, "swarmCharter is required to start a swarm group");
  if (raw.id !== undefined && raw.id !== group) throw new SwarmAccessError(403, "swarmCharter is invalid: id");
  const out = pick(raw, CHARTER_FIELDS, "");
  for (const key of ["repo", "start"]) {
    if (out[key] === undefined) throw new SwarmAccessError(403, `swarmCharter is invalid: ${key}`);
  }
  if (raw.objective !== undefined && raw.objective !== null) {
    if (!record(raw.objective)) throw new SwarmAccessError(403, "swarmCharter is invalid: objective");
    out.objective = pick(raw.objective, OBJECTIVE_FIELDS, "objective.");
  }
  return { id: group, ...out };
}

/** A stored charter block, or null when it isn't this group's. */
export function readCharter(block: Record<string, unknown> | null, group: string): SwarmCharter | null {
  if (!block || block.id !== group || !isSwarmHandle(block.leadHandle) || typeof block.channel !== "string") return null;
  return block as SwarmCharter;
}
