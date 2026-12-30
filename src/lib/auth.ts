/**
 * Optional passcode gate (T3_BOARD_PASSCODE). Pure Web Crypto, so the same code runs in
 * middleware (Edge) and route handlers (Node).
 *
 * Session cookie: `<expiresAtMs>.<base64url HMAC-SHA256(passcode, "t3-board-session:v1:<expiresAtMs>")>`.
 * Changing the passcode invalidates every session.
 */

export const SESSION_COOKIE = "t3_board_session";
export const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;

const encoder = new TextEncoder();

function base64url(bytes: ArrayBuffer): string {
  let binary = "";
  for (const byte of new Uint8Array(bytes)) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

async function hmac(secret: string, message: string): Promise<string> {
  const key = await crypto.subtle.importKey("raw", encoder.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return base64url(await crypto.subtle.sign("HMAC", key, encoder.encode(message)));
}

/** Constant-time comparison of two strings of possibly different lengths. */
export function constantTimeEqual(a: string, b: string): boolean {
  const ab = encoder.encode(a);
  const bb = encoder.encode(b);
  const len = Math.max(ab.length, bb.length);
  let diff = ab.length ^ bb.length;
  for (let i = 0; i < len; i++) diff |= (ab[i] ?? 0) ^ (bb[i] ?? 0);
  return diff === 0;
}

export async function createSessionToken(passcode: string, now = Date.now(), ttlMs = SESSION_TTL_MS): Promise<string> {
  const expires = now + ttlMs;
  return `${expires}.${await hmac(passcode, `t3-board-session:v1:${expires}`)}`;
}

export async function verifySessionToken(token: string | undefined | null, passcode: string, now = Date.now()): Promise<boolean> {
  if (!token) return false;
  const dot = token.indexOf(".");
  if (dot <= 0) return false;
  const expiresRaw = token.slice(0, dot);
  if (!/^\d{1,16}$/.test(expiresRaw)) return false;
  const expires = Number(expiresRaw);
  if (!Number.isFinite(expires) || expires <= now) return false;
  const expected = await hmac(passcode, `t3-board-session:v1:${expires}`);
  return constantTimeEqual(token.slice(dot + 1), expected);
}

/** Compares a submitted passcode with the configured one via their HMACs (constant time). */
export async function checkPasscode(submitted: string, passcode: string): Promise<boolean> {
  const [a, b] = await Promise.all([hmac("t3-board-passcode", submitted), hmac("t3-board-passcode", passcode)]);
  return constantTimeEqual(a, b);
}

/**
 * Paths that are never gated: the relay webhook and swarm feed (each has its own bearer auth), health,
 * the auth endpoints and login page, and everything a PWA install or Next.js needs.
 */
const PUBLIC_EXACT = new Set([
  "/api/t3-relay",
  "/api/swarm-feed",
  "/api/health",
  "/login",
  "/manifest.webmanifest",
  "/apple-touch-icon.png",
  "/icon.svg",
  "/favicon.ico",
  "/robots.txt",
]);
const PUBLIC_PREFIXES = ["/api/auth/", "/icons/", "/_next/"];

export function isPublicPath(pathname: string): boolean {
  const path = pathname.length > 1 ? pathname.replace(/\/+$/, "") : pathname;
  if (PUBLIC_EXACT.has(path)) return true;
  return PUBLIC_PREFIXES.some((prefix) => path.startsWith(prefix) || `${path}/` === prefix);
}

/** Where a successful login may send the browser: same-origin paths only. */
export function safeNext(next: unknown): string {
  if (typeof next !== "string" || !next.startsWith("/") || next.startsWith("//") || next.startsWith("/\\")) return "/";
  if (next.startsWith("/login") || next.startsWith("/api/")) return "/";
  return next;
}

export type GateDecision = { action: "allow" } | { action: "deny-api" } | { action: "redirect-login"; next: string };

/** The middleware's decision for a request, kept pure for tests. */
export async function gate(input: {
  pathname: string;
  search?: string;
  cookie: string | undefined;
  passcode: string | undefined;
  now?: number;
}): Promise<GateDecision> {
  const { pathname, search = "", cookie, passcode, now } = input;
  if (!passcode) return { action: "allow" };
  if (isPublicPath(pathname)) return { action: "allow" };
  if (await verifySessionToken(cookie, passcode, now)) return { action: "allow" };
  if (pathname.startsWith("/api/") || pathname.startsWith("/inspect/board")) return { action: "deny-api" };
  return { action: "redirect-login", next: safeNext(`${pathname}${search}`) };
}
