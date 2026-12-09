import { NextResponse } from "next/server";
import { getBoard } from "@/lib/board";
import { seedAllowed } from "@/lib/config";
import { seed } from "@/lib/seed";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST() {
  if (!seedAllowed()) {
    return NextResponse.json({ ok: false, error: "seeding is disabled in production (set BOARD_LOCAL=1 to allow)" }, { status: 403 });
  }
  try {
    const results = await seed(getBoard());
    const counts = results.reduce<Record<string, number>>((acc, r) => ((acc[r.status] = (acc[r.status] ?? 0) + 1), acc), {});
    return NextResponse.json({ ok: true, counts, results });
  } catch (error) {
    console.error("[t3-board] seed failed:", (error as Error).message);
    return NextResponse.json({ ok: false, error: "seed failed" }, { status: 500 });
  }
}
