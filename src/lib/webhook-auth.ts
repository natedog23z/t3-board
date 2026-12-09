import { createHash, createHmac, timingSafeEqual } from "node:crypto";

export type WebhookAuthResult =
  | { ok: true }
  | { ok: false; status: 401 | 503; error: string };

export function signBody(rawBody: string, secret: string): string {
  return `sha256=${createHmac("sha256", secret).update(rawBody, "utf8").digest("hex")}`;
}

/**
 * Constant-time string comparison. Both sides are hashed first so the comparison runs over
 * equal-length buffers and leaks neither content nor length through timing.
 */
export function safeEqual(a: string, b: string): boolean {
  const ha = createHash("sha256").update(a, "utf8").digest();
  const hb = createHash("sha256").update(b, "utf8").digest();
  return timingSafeEqual(ha, hb) && a.length === b.length;
}

function bearerToken(authorization: string | null | undefined): string | null {
  if (!authorization) return null;
  const match = /^Bearer\s+(.+)$/i.exec(authorization.trim());
  return match ? match[1]!.trim() : null;
}

/**
 * Verifies a t3-relay delivery: BOTH `Authorization: Bearer <secret>` and
 * `X-Relay-Signature: sha256=<hex HMAC-SHA256 of the raw body>` must match.
 * Fails closed (503) when no secret is configured. Never echoes the secret.
 */
export function verifyRelayRequest(input: {
  rawBody: string;
  authorization: string | null | undefined;
  signature: string | null | undefined;
  secret: string | undefined;
}): WebhookAuthResult {
  const { rawBody, authorization, signature, secret } = input;
  if (!secret) {
    return { ok: false, status: 503, error: "webhook secret is not configured" };
  }
  const token = bearerToken(authorization);
  if (!token) return { ok: false, status: 401, error: "missing bearer token" };
  if (!signature) return { ok: false, status: 401, error: "missing signature" };

  // Evaluate both checks before deciding, so a bad bearer and a bad signature take the same time.
  const bearerOk = safeEqual(token, secret);
  const signatureOk = safeEqual(signature.trim().toLowerCase(), signBody(rawBody, secret));
  if (!bearerOk || !signatureOk) return { ok: false, status: 401, error: "invalid credentials" };
  return { ok: true };
}

/** Pulls the two auth headers out of a Request (X-Hub-Signature-256 accepted as a fallback). */
export function relayAuthHeaders(headers: Headers): { authorization: string | null; signature: string | null } {
  return {
    authorization: headers.get("authorization"),
    signature: headers.get("x-relay-signature") ?? headers.get("x-hub-signature-256"),
  };
}
