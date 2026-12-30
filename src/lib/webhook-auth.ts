import { createHash, createHmac, timingSafeEqual } from "node:crypto";

export type WebhookAuthResult =
  /** `ownerHandle` is set only for a teammate's T3_SWARM_TEAM_TOKENS secret. */
  | { ok: true; ownerHandle?: string }
  | { ok: false; status: 401 | 503; error: string };

export interface RelayCredentials {
  /** The shared T3_RELAY_WEBHOOK_SECRET. */
  secret: string | undefined;
  /** T3_SWARM_TEAM_TOKENS entries. They win over the shared secret. */
  teamTokens?: readonly (readonly [secret: string, handle: string])[];
}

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

/** The configured secret a bearer token equals, and whose it is. Compares every entry, matched or not. */
function matchSecret(token: string, { secret, teamTokens = [] }: RelayCredentials): { secret: string; ownerHandle?: string } | null {
  let matched: { secret: string; ownerHandle?: string } | null = null;
  for (const [teamSecret, ownerHandle] of teamTokens) {
    if (safeEqual(token, teamSecret)) matched ??= { secret: teamSecret, ownerHandle };
  }
  const shared = Boolean(secret) && safeEqual(token, secret!);
  return matched ?? (shared ? { secret: secret! } : null);
}

/** Bearer-only auth for reads: whose token this is, or null when it matches nothing. */
export function resolveBearer(authorization: string | null | undefined, credentials: RelayCredentials): { ownerHandle?: string } | null {
  const token = bearerToken(authorization);
  const matched = token ? matchSecret(token, credentials) : null;
  return matched && { ownerHandle: matched.ownerHandle };
}

/**
 * Verifies a t3-relay delivery: BOTH `Authorization: Bearer <secret>` and
 * `X-Relay-Signature: sha256=<hex HMAC-SHA256 of the raw body>` must match, with the same secret
 * for both: a teammate's own, or the shared one.
 * Fails closed (503) when no secret is configured. Never echoes the secret.
 */
export function verifyRelayRequest(
  input: RelayCredentials & {
    rawBody: string;
    authorization: string | null | undefined;
    signature: string | null | undefined;
  },
): WebhookAuthResult {
  const { rawBody, authorization, signature, secret, teamTokens } = input;
  if (!secret && !teamTokens?.length) {
    return { ok: false, status: 503, error: "webhook secret is not configured" };
  }
  const token = bearerToken(authorization);
  if (!token) return { ok: false, status: 401, error: "missing bearer token" };
  if (!signature) return { ok: false, status: 401, error: "missing signature" };

  // Evaluate both checks before deciding, so a bad bearer and a bad signature take the same time.
  const matched = matchSecret(token, { secret, teamTokens });
  const signatureOk = safeEqual(signature.trim().toLowerCase(), signBody(rawBody, matched?.secret ?? "unmatched"));
  if (!matched || !signatureOk) return { ok: false, status: 401, error: "invalid credentials" };
  return { ok: true, ownerHandle: matched.ownerHandle };
}

/** Pulls the two auth headers out of a Request (X-Hub-Signature-256 accepted as a fallback). */
export function relayAuthHeaders(headers: Headers): { authorization: string | null; signature: string | null } {
  return {
    authorization: headers.get("authorization"),
    signature: headers.get("x-relay-signature") ?? headers.get("x-hub-signature-256"),
  };
}
