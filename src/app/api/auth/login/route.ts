import { NextResponse } from "next/server";
import { SESSION_COOKIE, SESSION_TTL_MS, checkPasscode, createSessionToken, safeNext } from "@/lib/auth";
import { passcode as configuredPasscode } from "@/lib/config";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

async function readBody(request: Request): Promise<{ passcode: string; next: string; json: boolean }> {
  const type = request.headers.get("content-type") ?? "";
  if (type.includes("application/json")) {
    const body = (await request.json().catch(() => ({}))) as { passcode?: unknown; next?: unknown };
    return { passcode: typeof body.passcode === "string" ? body.passcode : "", next: safeNext(body.next), json: true };
  }
  const form = await request.formData().catch(() => null);
  const pass = form?.get("passcode");
  return { passcode: typeof pass === "string" ? pass : "", next: safeNext(form?.get("next")), json: false };
}

export async function POST(request: Request) {
  const expected = configuredPasscode();
  const { passcode, next, json } = await readBody(request);

  if (!expected) {
    return json ? NextResponse.json({ ok: true, next }) : NextResponse.redirect(new URL(next, request.url), 303);
  }

  if (!passcode || !(await checkPasscode(passcode, expected))) {
    await new Promise((resolve) => setTimeout(resolve, 400)); // slow down guessing
    if (json) return NextResponse.json({ ok: false, error: "Wrong passcode" }, { status: 401 });
    const url = new URL("/login", request.url);
    url.searchParams.set("error", "1");
    if (next !== "/") url.searchParams.set("next", next);
    return NextResponse.redirect(url, 303);
  }

  const isHttps = request.headers.get("x-forwarded-proto") === "https" || new URL(request.url).protocol === "https:";
  const response = json ? NextResponse.json({ ok: true, next }) : NextResponse.redirect(new URL(next, request.url), 303);
  response.cookies.set(SESSION_COOKIE, await createSessionToken(expected), {
    httpOnly: true,
    secure: isHttps,
    sameSite: "lax",
    path: "/",
    maxAge: Math.floor(SESSION_TTL_MS / 1000),
  });
  return response;
}
