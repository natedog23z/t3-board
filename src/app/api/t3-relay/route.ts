import { NextResponse } from "next/server";
import { getBoard } from "@/lib/board";
import { webhookSecret } from "@/lib/config";
import { ingestEvent } from "@/lib/ingest";
import { relayAuthHeaders, verifyRelayRequest } from "@/lib/webhook-auth";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const MAX_BODY_BYTES = 1_000_000;

export async function POST(request: Request) {
  // Raw body first: the signature covers these exact bytes.
  const rawBody = await request.text();
  if (Buffer.byteLength(rawBody, "utf8") > MAX_BODY_BYTES) {
    return NextResponse.json({ ok: false, error: "payload too large" }, { status: 413 });
  }

  const auth = verifyRelayRequest({ rawBody, ...relayAuthHeaders(request.headers), secret: webhookSecret() });
  if (!auth.ok) return NextResponse.json({ ok: false, error: auth.error }, { status: auth.status });

  let payload: unknown;
  try {
    payload = JSON.parse(rawBody);
  } catch {
    return NextResponse.json({ ok: false, error: "body is not valid JSON" }, { status: 400 });
  }

  const type = (payload as { type?: unknown } | null)?.type;
  if (type === "relay.tick") return NextResponse.json({ ok: true, ignored: true });

  try {
    const results = await ingestEvent(getBoard(), payload);
    if (results.length === 1 && results[0]!.status === "invalid") {
      return NextResponse.json({ ok: false, error: results[0]!.reason }, { status: 400 });
    }
    return NextResponse.json({ ok: true, results });
  } catch (error) {
    // 5xx makes t3-relay retry; every write is idempotent, so a retry is safe.
    console.error("[t3-board] ingest failed:", (error as Error).message);
    return NextResponse.json({ ok: false, error: "ingest failed" }, { status: 502 });
  }
}

export function GET() {
  return NextResponse.json({ ok: true, endpoint: "t3-relay", method: "POST" });
}
