import { NextResponse } from "next/server";
import { BoardError } from "@vercel/board";
import { getBoard } from "@/lib/board";
import { swarmTeamTokens, webhookSecret } from "@/lib/config";
import { readSwarmFeed } from "@/lib/swarm-feed";
import { isSwarmGroup } from "@/lib/swarm-group";
import { resolveBearer } from "@/lib/webhook-auth";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const DEFAULT_LIMIT = 100;
/** The most replies one Board read answers. */
const MAX_LIMIT = 500;

const json = (body: unknown, status = 200) => NextResponse.json(body, { status, headers: { "cache-control": "no-store" } });

/** Without `group`: which teammate this token is. With it: that swarm group's charter, pods and bridged messages. */
export async function GET(request: Request) {
  const auth = resolveBearer(request.headers.get("authorization"), { secret: webhookSecret(), teamTokens: swarmTeamTokens() });
  if (!auth) return json({ ok: false, error: "invalid credentials" }, 401);
  const self = auth.ownerHandle;
  if (!self) return json({ ok: false, error: "team token required" }, 403);

  const params = new URL(request.url).searchParams;
  const group = params.get("group");
  if (group === null) return json({ ok: true, self });
  if (!isSwarmGroup(group)) return json({ ok: false, error: "invalid group" }, 400);

  const after = params.get("after") || undefined;
  const wanted = Math.trunc(Number(params.get("limit") ?? DEFAULT_LIMIT));
  const limit = wanted >= 1 ? Math.min(wanted, MAX_LIMIT) : DEFAULT_LIMIT;
  try {
    const feed = await readSwarmFeed(getBoard(), { group, self, after, limit });
    return feed ? json({ ok: true, ...feed }) : json({ ok: false, error: "group not found" }, 404);
  } catch (error) {
    if (after && error instanceof BoardError && (error.status === 400 || error.status === 404)) {
      return json({ ok: false, error: "invalid after" }, 400);
    }
    console.error("[t3-board] reading swarm feed failed:", (error as Error).message);
    return json({ ok: false, error: "could not read the board" }, 502);
  }
}
