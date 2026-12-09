import { NextResponse } from "next/server";
import { BoardError } from "@vercel/board";
import { getReader } from "@/lib/board";
import { getEpicDetail } from "@/lib/queries";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(_request: Request, context: { params: Promise<{ id: string }> }) {
  const { id } = await context.params;
  if (!/^[A-Za-z0-9_.:-]{1,128}$/.test(id)) {
    return NextResponse.json({ ok: false, error: "invalid id" }, { status: 400 });
  }
  try {
    const epic = await getEpicDetail(getReader(), id);
    if (!epic) return NextResponse.json({ ok: false, error: "not an epic" }, { status: 404 });
    return NextResponse.json({ ok: true, epic }, { headers: { "cache-control": "no-store" } });
  } catch (error) {
    if (error instanceof BoardError && (error.status === 404 || error.status === 400)) {
      return NextResponse.json({ ok: false, error: "not found" }, { status: 404 });
    }
    console.error("[t3-board] reading epic failed:", (error as Error).message);
    return NextResponse.json({ ok: false, error: "could not read the board" }, { status: 502 });
  }
}
