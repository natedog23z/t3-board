import { isSwarmHandle } from "./swarm-group";

/**
 * Environment parsing. Everything here reads process.env at call time (never at import time),
 * so tests and serverless cold starts see the current values.
 */

/** @vercel/board's ChannelPath: `^[a-z0-9][a-z0-9_-]*(?:/[a-z0-9][a-z0-9_-]*)*$`, max 2048 chars. */
export const CHANNEL_PATH_RE = /^[a-z0-9][a-z0-9_-]*(?:\/[a-z0-9][a-z0-9_-]*)*$/;

/**
 * Turns any string into a valid ChannelPath, or null when nothing usable is left.
 * `"My App!"` → `"my-app"`, `"Team/Web App"` → `"team/web-app"`.
 */
export function sanitizeChannel(input: unknown): string | null {
  if (typeof input !== "string") return null;
  const segments = input
    .toLowerCase()
    .split("/")
    .map((segment) =>
      segment
        .replace(/[^a-z0-9_-]+/g, "-")
        .replace(/-{2,}/g, "-")
        .replace(/^[-_]+/, "")
        .replace(/-+$/, ""),
    )
    .filter((segment) => segment.length > 0);
  if (segments.length === 0) return null;
  const path = segments.join("/").slice(0, 2048).replace(/[/-]+$/, "");
  return CHANNEL_PATH_RE.test(path) ? path : null;
}

export function defaultChannel(): string {
  return sanitizeChannel(process.env.T3_BOARD_DEFAULT_CHANNEL) ?? "general";
}

let cachedMapSource: string | undefined;
let cachedMap: Record<string, string> = {};

/**
 * `T3_BOARD_PROJECT_MAP`: JSON `{ "<projectId>": "<channel>" }`. Invalid JSON or values are
 * ignored (never thrown) so a typo can't take down ingest; unknown projects use the default.
 */
export function projectMap(): Record<string, string> {
  const source = process.env.T3_BOARD_PROJECT_MAP ?? "";
  if (source === cachedMapSource) return cachedMap;
  const map: Record<string, string> = {};
  if (source.trim() !== "") {
    try {
      const parsed: unknown = JSON.parse(source);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        for (const [projectId, channel] of Object.entries(parsed as Record<string, unknown>)) {
          const clean = sanitizeChannel(channel);
          if (clean) map[projectId.trim()] = clean;
        }
      }
    } catch {
      console.warn("[t3-board] T3_BOARD_PROJECT_MAP is not valid JSON; using the default channel for every project");
    }
  }
  cachedMapSource = source;
  cachedMap = map;
  return map;
}

/** The board channel for a relay projectId. */
export function channelForProject(projectId: string | undefined): string {
  if (projectId) {
    const mapped = projectMap()[projectId.trim()];
    if (mapped) return mapped;
  }
  return defaultChannel();
}

/**
 * Local mode: `BOARD_LOCAL=1`, or any non-production run with nothing pointing at a hosted
 * board (no VERCEL, BOARD_URL, or BOARD_TOKEN).
 */
export function isLocalMode(): boolean {
  if (process.env.BOARD_LOCAL === "1") return true;
  if (process.env.BOARD_LOCAL === "0") return false;
  if (process.env.NODE_ENV === "production") return false;
  return !process.env.VERCEL && !process.env.BOARD_URL && !process.env.BOARD_TOKEN;
}

export function boardMode(): "local-memory" | "local" | "hosted" {
  if (!isLocalMode()) return "hosted";
  return process.env.BOARD_LOCAL_MEMORY === "1" ? "local-memory" : "local";
}

/** Dev seeding is allowed outside production, or in production only with BOARD_LOCAL=1. */
export function seedAllowed(): boolean {
  return process.env.NODE_ENV !== "production" || process.env.BOARD_LOCAL === "1";
}

export function passcode(): string | undefined {
  const value = process.env.T3_BOARD_PASSCODE;
  return value && value.length > 0 ? value : undefined;
}

export function webhookSecret(): string | undefined {
  const value = process.env.T3_RELAY_WEBHOOK_SECRET;
  return value && value.length > 0 ? value : undefined;
}

/**
 * `T3_SWARM_TEAM_TOKENS`: JSON `{ "<secret>": "<handle>" }`, one secret per teammate. Invalid JSON
 * or handles are dropped (that token then answers 401) and never logged with their value.
 */
export function swarmTeamTokens(): [secret: string, handle: string][] {
  const source = process.env.T3_SWARM_TEAM_TOKENS ?? "";
  if (source.trim() === "") return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(source);
  } catch {
    parsed = null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    console.warn("[t3-board] T3_SWARM_TEAM_TOKENS is not a JSON object; no team token will be accepted");
    return [];
  }
  const tokens: [string, string][] = [];
  for (const [secret, handle] of Object.entries(parsed)) {
    if (secret.trim() !== "" && isSwarmHandle(handle)) tokens.push([secret.trim(), handle]);
    else console.warn("[t3-board] T3_SWARM_TEAM_TOKENS has an entry with an empty secret or an invalid handle; ignoring it");
  }
  return tokens;
}
