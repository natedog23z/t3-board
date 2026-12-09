import { NextResponse, type NextRequest } from "next/server";
import { SESSION_COOKIE, gate } from "@/lib/auth";

export async function middleware(request: NextRequest) {
  const passcode = process.env.T3_BOARD_PASSCODE || undefined;
  const decision = await gate({
    pathname: request.nextUrl.pathname,
    search: request.nextUrl.search,
    cookie: request.cookies.get(SESSION_COOKIE)?.value,
    passcode,
  });
  if (decision.action === "allow") return NextResponse.next();
  if (decision.action === "deny-api") {
    return NextResponse.json({ error: { code: "unauthorized", message: "passcode required" } }, { status: 401 });
  }
  const url = request.nextUrl.clone();
  url.pathname = "/login";
  url.search = decision.next === "/" ? "" : `?next=${encodeURIComponent(decision.next)}`;
  return NextResponse.redirect(url);
}

export const config = {
  // Static build output never needs the gate; everything else goes through gate()'s allow-list.
  matcher: ["/((?!_next/static|_next/image).*)"],
};
