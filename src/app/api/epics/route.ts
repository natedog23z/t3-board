import { NextResponse } from "next/server";
import { getReader } from "@/lib/board";
import { boardMode, sanitizeChannel } from "@/lib/config";
import { listEpics, type StatusFilter } from "@/lib/queries";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(request: Request) {
  const url = new URL(request.url);
  const statusParam = url.searchParams.get("status");
  const status: StatusFilter = statusParam === "shipped" || statusParam === "all" ? statusParam : "active";
  const channel = sanitizeChannel(url.searchParams.get("channel") ?? "") ?? undefined;
  const limit = Number(url.searchParams.get("limit") ?? 60);
  try {
    const result = await listEpics(getReader(), { status, channel, limit: Number.isFinite(limit) ? limit : 60 });
    return NextResponse.json(
      { ok: true, mode: boardMode(), status, channel: channel ?? null, fetchedAt: new Date().toISOString(), ...result },
      { headers: { "cache-control": "no-store" } },
    );
  } catch (error) {
    console.error("[t3-board] listing epics failed:", (error as Error).message);
    return NextResponse.json({ ok: false, error: "could not read the board" }, { status: 502 });
  }
}
