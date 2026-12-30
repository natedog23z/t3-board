import { board, type Board } from "@vercel/board";
import { local } from "@vercel/board/backend-local";
import { boardMode } from "./config";

/** The one profile every ingest write and idempotency lookup goes through. */
export const WRITER_PROFILE = "t3-relay";
/** The profile the UI and /inspect read as. */
export const VIEWER_PROFILE = "viewer";

type BoardCache = { key: string; team: Board };
const globalForBoard = globalThis as typeof globalThis & { __t3Board?: BoardCache };

function createBoard(mode: ReturnType<typeof boardMode>): Board {
  if (mode === "local-memory") return board({ backend: local({ memory: true }) });
  if (mode === "local") return board({ backend: local({ dir: process.env.BOARD_LOCAL_DIR || ".board" }) });
  // Hosted Vercel Board: the deployment's OIDC token (or BOARD_URL / BOARD_TOKEN) — no database to run.
  const name = process.env.BOARD_NAME?.trim();
  return board(name ? { name } : undefined);
}

/**
 * The board handle, cached on globalThis so Next.js HMR neither reopens SQLite nor loses an
 * in-memory board. The cache key changes when the mode or local dir does.
 */
export function getBoard(): Board {
  const mode = boardMode();
  const key = `${mode}:${process.env.BOARD_LOCAL_DIR || ".board"}:${process.env.BOARD_NAME ?? ""}`;
  const cached = globalForBoard.__t3Board;
  if (cached && cached.key === key) return cached.team;
  const team = createBoard(mode);
  globalForBoard.__t3Board = { key, team };
  return team;
}

/** The canonical writer: owns every `wf-*`, `th-*`, `evt-*`, and `grp-*` idempotency key. */
export function getWriter(team: Board = getBoard()): Board {
  return team.as(WRITER_PROFILE);
}

/** A read-only handle for the UI's queries and the inspector. */
export function getReader(team: Board = getBoard()): Board {
  return team.as(VIEWER_PROFILE, { can: ["read"] });
}
