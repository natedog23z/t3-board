import { inspector } from "@vercel/board/inspect";
import { getBoard, getReader } from "@/lib/board";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type Handler = (request: Request) => Promise<Response>;
let cached: { team: unknown; handler: Handler } | undefined;

/** The board's own inspector UI, read-only: it acts as `viewer` narrowed to `can: ["read"]`. */
function handler(): Handler {
  const team = getBoard();
  if (!cached || cached.team !== team) {
    cached = { team, handler: inspector({ board: getReader(team), basePath: "/inspect" }) };
  }
  return cached.handler;
}

// Only reads are mounted; writes get 405 from Next.js (and the handle can't write anyway).
export function GET(request: Request) {
  return handler()(request);
}

export function HEAD(request: Request) {
  return handler()(request);
}
