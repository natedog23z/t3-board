import type { Board, MessageView } from "@vercel/board";
import { getWriter } from "./board";
import { EVENT_FENCE, findSwarmGroup, parseFence } from "./ingest";
import { podHandle, type SwarmCharter } from "./swarm-group";
import { parseSwarmMessage, readSwarmPilot, swarmPhaseTerminal, type SwarmMessageKind, type SwarmPilotPhase } from "./swarm-pilot";

export interface SwarmFeedPod {
  podId: string;
  handle: string;
  role: "lead" | "guest";
  phase: SwarmPilotPhase;
  bestScore?: number;
  candidateSha?: string;
  updated: string;
}

export interface SwarmFeedMessage {
  id: string;
  eventId: string;
  podId: string;
  handle: string;
  from: string;
  to: string;
  kind: SwarmMessageKind;
  branch?: string;
  sha?: string;
  files: string[];
  body: string;
  at: string;
}

export interface SwarmFeed {
  group: string;
  self: string;
  charter: SwarmCharter;
  /** Null until the Lead's pod root exists. */
  leadPhase: SwarmPilotPhase | null;
  leadTerminal: boolean;
  pods: SwarmFeedPod[];
  messages: SwarmFeedMessage[];
  nextAfter: string | null;
}

function feedPod(root: MessageView, { id: group, leadHandle }: SwarmCharter): SwarmFeedPod | null {
  const l = root.labels;
  // A root created out of order has its run ID before its `pid`.
  const podId = l.pid ?? l.run?.replace(/^swarm-pilot:/, "");
  const handle = podId && podHandle(group, podId, leadHandle);
  if (!handle) return null;
  const sp = readSwarmPilot(l);
  const best = sp?.objective?.best;
  return {
    podId,
    handle,
    role: podId === group ? "lead" : "guest",
    phase: sp?.phase ?? "deciding",
    ...(best !== undefined ? { bestScore: best } : {}),
    ...(l.sha ? { candidateSha: l.sha } : {}),
    updated: l.updated ?? root.createdAt,
  };
}

function feedMessage(reply: MessageView, { id: group, leadHandle }: SwarmCharter): SwarmFeedMessage | null {
  const block = reply.deleted ? null : parseFence(reply.text, EVENT_FENCE);
  const data = block?.data as Record<string, unknown> | undefined;
  if (!data || typeof block?.eventId !== "string" || typeof data.pilotId !== "string") return null;
  const handle = podHandle(group, data.pilotId, leadHandle);
  const message = parseSwarmMessage(data, reply.createdAt);
  if (!handle || !message) return null;
  const { from, to, kind, branch, sha, files, body, at } = message;
  return {
    id: reply.id,
    eventId: block.eventId,
    podId: data.pilotId,
    handle,
    from,
    to,
    kind,
    ...(branch ? { branch } : {}),
    ...(sha ? { sha } : {}),
    files,
    body,
    at,
  };
}

/**
 * One group's charter, pods and bridged messages, or null when it has no charter. Costs the charter
 * lookup plus two reads however many pods there are: pods come from their roots' labels.
 *
 * `after` answers the first `limit` messages since that one. Without it, like any Board thread, the
 * newest `limit`: a joining pod starts from what's current, then follows `nextAfter`.
 */
export async function readSwarmFeed(
  team: Board,
  { group, self, after, limit }: { group: string; self: string; after?: string; limit: number },
): Promise<SwarmFeed | null> {
  // The charter's key belongs to the profile that posted it.
  const board = getWriter(team);
  const thread = await findSwarmGroup(board, group);
  if (!thread) return null;
  const { charter, rootId } = thread;
  const [page, feed] = await Promise.all([
    board.threads({ channel: charter.channel, label: { sg: group }, limit: 100 }),
    board.thread(rootId, { limit, ...(after ? { after } : {}) }),
  ]);
  const pods = page.threads
    .map((t) => feedPod(t.message, charter))
    .filter((pod): pod is SwarmFeedPod => pod !== null)
    .sort((a, b) => Number(b.role === "lead") - Number(a.role === "lead") || a.podId.localeCompare(b.podId));
  const leadPhase = pods.find((pod) => pod.role === "lead")?.phase ?? null;
  return {
    group,
    self,
    charter,
    leadPhase,
    leadTerminal: leadPhase !== null && swarmPhaseTerminal(leadPhase),
    pods,
    messages: feed.replies.map((reply) => feedMessage(reply, charter)).filter((m): m is SwarmFeedMessage => m !== null),
    // The last reply read, so an unreadable one can't hold the cursor in place.
    nextAfter: feed.replies.at(-1)?.id ?? after ?? null,
  };
}
