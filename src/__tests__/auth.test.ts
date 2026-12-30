import { afterEach, describe, expect, it } from "vitest";
import { NextRequest } from "next/server";
import {
  SESSION_COOKIE,
  checkPasscode,
  constantTimeEqual,
  createSessionToken,
  gate,
  isPublicPath,
  safeNext,
  verifySessionToken,
} from "@/lib/auth";
import { middleware } from "@/middleware";

const PASS = "correct horse battery";

describe("session tokens", () => {
  it("verifies a fresh token", async () => {
    const token = await createSessionToken(PASS);
    expect(await verifySessionToken(token, PASS)).toBe(true);
  });

  it("rejects tampered, wrong-passcode, malformed, and expired tokens", async () => {
    const now = Date.now();
    const token = await createSessionToken(PASS, now);
    const [exp, sig] = token.split(".");
    const flipped = sig!.slice(0, -1) + (sig!.endsWith("A") ? "B" : "A");
    expect(await verifySessionToken(`${exp}.${flipped}`, PASS)).toBe(false);
    expect(await verifySessionToken(`${Number(exp) + 1000}.${sig}`, PASS)).toBe(false);
    expect(await verifySessionToken(token, "other passcode")).toBe(false);
    expect(await verifySessionToken("garbage", PASS)).toBe(false);
    expect(await verifySessionToken("", PASS)).toBe(false);
    expect(await verifySessionToken(undefined, PASS)).toBe(false);
    const short = await createSessionToken(PASS, now, 1000);
    expect(await verifySessionToken(short, PASS, now + 2000)).toBe(false);
  });

  it("checks passcodes in constant time", async () => {
    expect(await checkPasscode(PASS, PASS)).toBe(true);
    expect(await checkPasscode("nope", PASS)).toBe(false);
    expect(constantTimeEqual("abc", "abcd")).toBe(false);
    expect(constantTimeEqual("abc", "abc")).toBe(true);
  });
});

describe("route rules", () => {
  it.each([
    "/api/t3-relay",
    "/api/swarm-feed",
    "/api/health",
    "/api/auth/login",
    "/api/auth/logout",
    "/login",
    "/manifest.webmanifest",
    "/icons/icon-192.png",
    "/icons/icon-512-maskable.png",
    "/apple-touch-icon.png",
    "/_next/static/chunks/main.js",
    "/icon.svg",
  ])("never gates %s", (path) => {
    expect(isPublicPath(path)).toBe(true);
  });

  it.each(["/", "/inspect", "/inspect/board/threads", "/api/epics", "/api/epics/12", "/api/dev/seed", "/api/t3-relay-other", "/api/swarm-feed/x", "/loginx"])("gates %s", (path) => {
    expect(isPublicPath(path)).toBe(false);
  });

  it("only redirects to same-origin paths", () => {
    expect(safeNext("/?status=all")).toBe("/?status=all");
    expect(safeNext("//evil.com")).toBe("/");
    expect(safeNext("https://evil.com")).toBe("/");
    expect(safeNext("/\\evil.com")).toBe("/");
    expect(safeNext("/login")).toBe("/");
    expect(safeNext(undefined)).toBe("/");
  });

  it("gate: open without a passcode, redirect pages and 401 APIs with one", async () => {
    expect(await gate({ pathname: "/", cookie: undefined, passcode: undefined })).toEqual({ action: "allow" });
    expect(await gate({ pathname: "/", search: "?status=all", cookie: undefined, passcode: PASS })).toEqual({ action: "redirect-login", next: "/?status=all" });
    expect(await gate({ pathname: "/api/epics", cookie: "bad", passcode: PASS })).toEqual({ action: "deny-api" });
    expect(await gate({ pathname: "/api/t3-relay", cookie: undefined, passcode: PASS })).toEqual({ action: "allow" });
    const token = await createSessionToken(PASS);
    expect(await gate({ pathname: "/api/epics", cookie: token, passcode: PASS })).toEqual({ action: "allow" });
  });
});

describe("middleware", () => {
  afterEach(() => {
    delete process.env.T3_BOARD_PASSCODE;
  });

  const req = (path: string, cookie?: string) =>
    new NextRequest(new URL(path, "https://board.example"), { headers: cookie ? { cookie: `${SESSION_COOKIE}=${cookie}` } : {} });

  it("lets everything through when no passcode is set", async () => {
    const res = await middleware(req("/"));
    expect(res.headers.get("x-middleware-next")).toBe("1");
  });

  it("never blocks the relay webhook or PWA assets", async () => {
    process.env.T3_BOARD_PASSCODE = PASS;
    for (const path of ["/api/t3-relay", "/api/swarm-feed", "/api/health", "/manifest.webmanifest", "/icons/icon-192.png", "/apple-touch-icon.png", "/login", "/api/auth/login"]) {
      const res = await middleware(req(path));
      expect(res.headers.get("x-middleware-next"), path).toBe("1");
    }
  });

  it("redirects pages to /login and rejects APIs without a session", async () => {
    process.env.T3_BOARD_PASSCODE = PASS;
    const page = await middleware(req("/inspect"));
    expect(page.status).toBe(307);
    expect(page.headers.get("location")).toBe("https://board.example/login?next=%2Finspect");
    const api = await middleware(req("/api/epics"));
    expect(api.status).toBe(401);
  });

  it("allows a valid session cookie", async () => {
    process.env.T3_BOARD_PASSCODE = PASS;
    const res = await middleware(req("/", await createSessionToken(PASS)));
    expect(res.headers.get("x-middleware-next")).toBe("1");
  });
});
