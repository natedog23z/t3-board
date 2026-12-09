import { NextResponse } from "next/server";
import { boardMode, passcode, webhookSecret } from "@/lib/config";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export function GET() {
  return NextResponse.json(
    {
      ok: true,
      service: "t3-board",
      mode: boardMode(),
      webhookConfigured: Boolean(webhookSecret()),
      passcodeEnabled: Boolean(passcode()),
      time: new Date().toISOString(),
    },
    { headers: { "cache-control": "no-store" } },
  );
}
