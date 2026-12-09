# T3 Mission Control (`t3-board`) — Implementation Plan

Mobile-first, installable PWA dashboard for real-time read-only visibility into `t3-relay` workflow and thread events, backed by `@vercel/board` (`^0.71.2`).

---

## 1. Verified Platform Contracts (No Guessing)

### 1.1 `t3-relay` Webhook Contract (verified in `/Users/natef/t3-relay/src/webhook.ts`)
- **Method & Path:** `POST /api/t3-relay`
- **Headers sent by `WebhookForwarder.forward()`:**
  - `content-type: application/json`
  - `user-agent: t3-relay/0.1.0`
  - `authorization: Bearer <secret>`
  - `x-relay-signature: sha256=<hmac-sha256-hex-of-raw-body>`
  - `x-hub-signature-256: sha256=<hmac-sha256-hex-of-raw-body>`
  - `x-relay-event-id: <event.eventId>`
  - `x-relay-event-type: <event.type>`
- **Envelope (`OutboundRelayEvent`):**
  ```ts
  export interface OutboundRelayEvent {
    source: "t3-relay";
    machine: string;
    eventId: string;
    type: string;
    timestamp: string;
    data: unknown;
  }
  ```
- **Known `type` values:**
  - Workflow lifecycle: `workflow.run_started`, `workflow.run_paused`, `workflow.run_resumed`, `workflow.needs_input`, `workflow.run_ended`
  - Thread & PR activity: `thread.run_settled`, `thread.needs_input`, `pr.watch_wake`
  - Relay meta: `relay.stall`, `relay.gap`, `relay.tick`, `relay.batch` (`data.events: OutboundRelayEvent[]`)
- **Known `data` fields:** `projectId`, `threadId`, `parentThreadId`, `workflowRunId`, `parentWorkflowRunId`, `workflow`, `title`, `step`, `phase`, `outcome`, `reason`, `prUrl`, `prNumber`, `previewUrl`, `headSha`, `mergeSha`, `merged`, `stallKind`, `lastActivityAt`, `affectedEventTypes`, `summary`, `message`.
- **Auth Verification Rules:**
  - Read raw request body with `await request.text()` **before** JSON parsing.
  - Require `T3_RELAY_WEBHOOK_SECRET` to be configured (fail closed with `503` if unset; never log secret).
  - Verify BOTH `Authorization: Bearer <secret>` AND `X-Relay-Signature: sha256=<hex>` using constant-time comparison (`crypto.timingSafeEqual`). Reject missing/invalid auth with `401`.

### 1.2 `@vercel/board` API Contract (verified against `@vercel/board@0.71.2`)
- **Production vs Local Backend:**
  - Hosted Vercel Board (default in prod): `board(name ? { name } : undefined)` — uses deployment OIDC token (or `BOARD_URL` / `BOARD_TOKEN`).
  - Local dev & tests: `board({ backend: local({ dir, memory }) })` from `@vercel/board/backend-local` (SQLite under `.board/local.db` for dev, `{ memory: true }` for unit tests).
  - Cache singleton on `globalThis` in local dev so Next.js HMR does not reopen SQLite or lose in-memory state.
- **Canonical Writer Profile & Idempotency (CRITICAL):**
  - Use one consistent handle `team.as("t3-relay")` for all ingest writes & lookups (`post`, `posted`, `reply`, `label`).
  - `id` in `post(channel, { text, labels, id })` and `reply(rootId, { text, id })` is an **idempotency key** scoped to the handle/profile — the board assigns its own `message.id` (`msg_...` on Vercel, numeric string on `local()`).
  - `posted(idempotencyKey)` returns the previously posted `MessageView` (with its board-assigned `message.id`) or throws `BoardError` (`code === "post_not_found"`, status 404).
  - This allows **stateless, cold-start-safe thread resolution**:
    - Epic root key: `wf-${workflowRunId}`
    - Standalone thread root key: `th-${parentThreadId ?? threadId}`
    - Reply key: `evt-${event.eventId}`
  - Retries with the same `id` return the original message without duplicating.
- **Channel & Label Constraints (from `contract/schemas.ts`):**
  - `ChannelPath`: `^[a-z0-9][a-z0-9_-]*(?:/[a-z0-9][a-z0-9_-]*)*$` (max 2048 chars). Sanitize mapped project slugs to this format; fallback to `general`.
  - `LabelKey`: `^[a-z0-9][a-z0-9_.-]*$` (max 64 chars, cannot start with `board.`).
  - `LabelValue`: max 256 chars, no control characters (`/\p{Cc}/u`).
- **Reading Across Channels on Vercel's Hosted API (CRITICAL):**
  - On Vercel's hosted Board API, `team.threads()` **without** `channel` throws `501 not_supported`!
  - Therefore, cross-channel listing MUST paginate `team.channels()` (each `ChannelView` has `ch.path`), then call `team.threads({ channel: ch.path, limit })` per channel in parallel and merge/sort by latest activity.
- **Structured Metadata Without Requiring Schema Registration:**
  - Do NOT use `block("name@1", ...)` (requires `manage` at `*` to register schemas via `createSchema()`).
  - Instead, write crisp human-readable Markdown plus a fenced ```` ```t3-event\n{...}\n``` ```` JSON block. `@vercel/board` treats this as standard GFM Markdown (never fails `schema_not_found`), renders cleanly in `/inspect`, and provides lossless structured fields for the UI.
- **Embedded Inspector (`/inspect`):**
  - Mount `inspector({ board: readOnlyBoard, basePath: "/inspect" })` from `@vercel/board/inspect` at `src/app/inspect/[[...path]]/route.ts`.
  - Pass a read-only narrowed handle (`getBoard().as("viewer", { can: ["read"] })`) and expose only read-safe HTTP methods (or enforce read-only) so v1 remains strictly read-only visibility.

---

## 2. Architecture & File Layout

```text
t3-board/
├── PLAN.md
├── SETUP.md
├── .env.example
├── .gitignore                     # includes .board/, .next/, node_modules/, .env*
├── package.json                   # Next.js 15, React 19, Tailwind CSS v4, @vercel/board, Vitest
├── tsconfig.json
├── next.config.ts
├── vitest.config.ts
├── public/
│   ├── apple-touch-icon.png       # 180x180 crisp Mission Control PNG
│   ├── icon.svg                   # Source vector emblem
│   └── icons/
│       ├── icon-192.png
│       ├── icon-512.png
│       └── icon-512-maskable.png
└── src/
    ├── middleware.ts              # Optional T3_BOARD_PASSCODE gate (never blocks /api/t3-relay or PWA assets)
    ├── lib/
    │   ├── board.ts               # Board factory (hosted Vercel Board vs local SQLite/memory singleton)
    │   ├── config.ts              # Env parsing: T3_BOARD_PROJECT_MAP, default channel, local mode, passcode
    │   ├── webhook-auth.ts        # Constant-time Bearer + X-Relay-Signature HMAC-SHA256 verification
    │   ├── relay-types.ts         # OutboundRelayEvent & normalized parsed event types
    │   ├── ingest.ts              # Event -> channel/thread grouping, idempotent board writes, root label updates
    │   ├── steps.ts               # 6-stage step progress derivation (Plan -> Review -> Build -> QA -> CI -> Ship) + link/SHA extraction
    │   ├── queries.ts             # Cross-channel epic listing + single-epic detail hydration from @vercel/board
    │   ├── auth.ts                # Web Crypto HMAC signed session cookie (Edge + Node compatible)
    │   └── seed.ts                # Realistic Crab Dodger / UP / Prospect sample epic generator (uses ingest pipeline)
    ├── app/
    │   ├── layout.tsx             # Dark theme, safe-area viewport-fit=cover, appleWebApp metadata
    │   ├── globals.css            # Tailwind v4 + safe-area utilities + subtle animations
    │   ├── manifest.ts            # MetadataRoute.Manifest (/manifest.webmanifest)
    │   ├── page.tsx               # Mission Control Dashboard (server shell + live client board)
    │   ├── login/
    │   │   └── page.tsx           # Minimal high-contrast passcode screen
    │   ├── inspect/
    │   │   └── [[...path]]/route.ts # Read-only @vercel/board/inspect mount
    │   └── api/
    │       ├── t3-relay/route.ts  # POST signed webhook ingest
    │       ├── epics/route.ts     # GET filtered epic cards + channels
    │       ├── epics/[id]/route.ts# GET full epic timeline detail
    │       ├── health/route.ts    # GET health + backend mode
    │       ├── auth/
    │       │   ├── login/route.ts # POST passcode -> signed HttpOnly cookie
    │       │   └── logout/route.ts# POST clears cookie
    │       └── dev/
    │           └── seed/route.ts  # POST dev-only realistic seed (blocked in production unless BOARD_LOCAL=1)
    ├── components/
    │   ├── MissionControl.tsx     # Top bar, project pills, status tabs, polling loop, card grid, sheet state
    │   ├── EpicCard.tsx           # Status badge, repo pill, relative time, 6-step bar, PR/Preview/SHA chips
    │   ├── StepProgressBar.tsx    # Compact 6-stage visual progress bar (Plan -> Review -> Build -> QA -> CI -> Ship)
    │   ├── EpicDetailSheet.tsx    # Slide-over (desktop) / bottom sheet (mobile) chronological timeline
    │   └── StatusBadge.tsx        # High-contrast semantic status badges
    └── __tests__/
        ├── webhook-auth.test.ts   # Valid auth, bad sig, bad bearer, missing headers, timing-safe
        ├── ingest.test.ts         # Grouping by workflowRunId/threadId, out-of-order, eventId idempotency, project map
        ├── steps.test.ts          # 6-stage progress derivation, multi-round QA/fix, PR/Preview/SHA extraction
        └── auth.test.ts           # Signed cookie verification, expiry, middleware route allow/deny rules
```

---

## 3. Detailed Behavior Specifications

### 3.1 Event-to-Thread Model (`src/lib/ingest.ts`)
- **Project Map (`T3_BOARD_PROJECT_MAP`):**
  - JSON mapping `projectId -> channelName`, e.g.:
    `{"a5c06baf-2ec9-4e09-9876-6ed02269b794":"crab-dodger","a931b715-234b-41e1-a1c7-e2aaad8878b6":"up","5d8c7e67-6451-4d3e-8ba4-363bd7513312":"prospect"}`
  - Unknown or missing `projectId` falls back to `T3_BOARD_DEFAULT_CHANNEL` (default `"general"`).
- **Workflow Epics (`data.workflowRunId` present):**
  1. Look up existing root via `writer.posted("wf-" + workflowRunId)`.
  2. If missing (404 `post_not_found`), create root via `writer.post(channel, { text, labels, id: "wf-" + workflowRunId })`.
     - Root labels: `kind="epic"`, `status="running"`, `workflow=<sanitized>`, `run=<workflowRunId>`, plus optional `project`, `machine`.
  3. If event is `workflow.run_started`:
     - If root was just created, done (no duplicate self-reply).
     - If root existed (e.g., an out-of-order step created a placeholder root first), post a reply `evt-${eventId}` and ensure root labels (`workflow`, `project`) are populated.
  4. For all other workflow events (`thread.run_settled`, `pr.watch_wake`, `workflow.needs_input`, `workflow.run_paused`, `workflow.run_resumed`, `workflow.run_ended`, `relay.stall`):
     - Post reply to `root.id` with `id: "evt-" + event.eventId`.
     - Update root labels with `writer.label(root.id, { set })`:
       - `workflow.run_paused` / `workflow.needs_input` / `relay.stall` → `status="paused"`
       - `workflow.run_ended`:
         - `merged` if `outcome === "merged"` or `merged === true` or `mergeSha` is present
         - `cancelled` if `outcome === "cancelled"` or `"canceled"`
         - `stopped` if `outcome === "stopped"` or `"failed"` or `"error"` or `"aborted"`
         - `completed` otherwise
       - `workflow.run_resumed` or active step `thread.run_settled` → `status="running"` (only if current root status is not already terminal `merged|completed|stopped|cancelled`)
       - Propagate `pr` (PR URL), `preview` (preview URL), `sha` (`mergeSha ?? headSha`), `step` (latest step/phase) onto root labels when present.
- **Standalone Threads (no `workflowRunId`, has `parentThreadId` or `threadId`):**
  - Root idempotency key: `th-${parentThreadId ?? threadId}`.
  - Create root if absent (`kind="thread"`), reply with `id: "evt-" + event.eventId`, update `status` (`paused` on `thread.needs_input`/`relay.stall`, `stopped` on `outcome === "failed" | "interrupted"`, `completed` on completed `thread.run_settled`).
- **`relay.batch`:** Unwrap `data.events` and process each child event sequentially, returning aggregate results.
- **`relay.tick`:** No-op `200 { ok: true, ignored: true }` (avoid cluttering channels with heartbeats).

### 3.2 Six-Stage Step Progress Bar (`src/lib/steps.ts`)
Stages in order: `Plan` → `Review` → `Build` → `QA` → `CI` → `Ship`.
- Parse step/phase from each event's structured `t3-event` block (`data.step`, `data.phase`, `type`, `data.outcome`).
- Mapping rules:
  - `plan`: `/^(plan|planning|spec|design)/i` (e.g. `plan-v1`, `plan-v2`)
  - `review`: `/^(plan[-_]?review|review|spec[-_]?review|code[-_]?review)/i`
  - `build`: `/^(build|implement|fix|code|dev)/i` (e.g. `build`, `fix-r1`, `fix-r2`)
  - `qa`: `/^(qa|test|verify|browser[-_]?qa)/i` (e.g. `qa-r1`, `qa-r2`)
  - `ci`: `/^(ci|pr|checks|preview|ready[-_]?to[-_]?merge)/i` or `type === "pr.watch_wake"`
  - `ship`: `/^(ship|merge|merged|done)/i` or (`type === "workflow.run_ended"` with `completed`/`merged`)
- Status per stage:
  - `completed`: stage seen with successful completion, OR earlier than a later completed/active stage.
  - `active`: latest in-progress stage while epic is `running` (or next stage after last completed step while epic is `running`).
  - `blocked`: current stage when epic is `paused` / `needs_input` / `relay.stall`.
  - `failed`: stage that failed or ended in `stopped`/`cancelled`.
  - `pending`: not yet reached.
- Track per-stage round count (e.g., `qa` seen twice → `qa-r1`, `qa-r2`) so the UI can show clean round badges (`×2`).

### 3.3 Mobile-First PWA UI & Auth Gate
- **Viewport & Layout:**
  - Designed for `390×844` iPhone first: zero horizontal overflow, sticky translucent top bar with `env(safe-area-inset-top)`, minimum `44px` touch targets, `16px` input font size on `/login` to prevent iOS Safari zoom.
  - Desktop (`md:` / `lg:`): centered max-width `1120px`, 2-column epic card grid, right-side detail drawer (`480px` wide).
- **Live Refresh:**
  - Auto-polls `/api/epics` every 7s (pauses when tab is hidden; immediate refresh on focus or tap of Refresh button).
  - Header shows live status dot (`Live` / `Syncing` / `Offline`) + relative timestamp.
- **Passcode Gate (`T3_BOARD_PASSCODE`):**
  - Unset → open directly.
  - Set → `src/middleware.ts` enforces signed HttpOnly cookie `t3_board_session` on `/`, `/inspect*`, `/api/epics*`, `/api/dev/*`.
  - Always bypasses auth cookie check for `/api/t3-relay` (HMAC + Bearer only), `/api/health`, `/api/auth/*`, `/login`, `/manifest.webmanifest`, `/icons/*`, `/apple-touch-icon.png`, `/_next/*`.

---

## 4. Verification Plan
1. **Unit tests (`npm test`):**
   - `webhook-auth.test.ts`: valid Bearer + HMAC, bad signature, bad bearer, missing headers, empty secret fail-closed.
   - `ingest.test.ts`: epic grouping across `run_started` → `thread.run_settled` steps → `pr.watch_wake` → `run_paused` → `run_ended`, idempotency on duplicate `eventId` and duplicate `run_started`, out-of-order events, `projectId -> channel` mapping & fallback, `relay.batch`, standalone threads.
   - `steps.test.ts`: 6-stage derivation (`plan-v1`, `plan-review`, `build`, `qa-r1`, `fix-r1`, `qa-r2`, `pr.watch_wake`, `run_paused`, `run_ended` merged/stopped), PR/Preview/SHA extraction.
   - `auth.test.ts`: cookie signing/verification, tampered/expired cookies, route matcher rules ensuring `/api/t3-relay` and PWA manifest/icons are never blocked.
2. **Typecheck & Production Build:** `npm run typecheck` + `npm run build` clean with zero errors.
3. **Real Browser QA (local dev server with `BOARD_LOCAL=1`):**
   - Send real signed `POST /api/t3-relay` webhooks covering full epic lifecycle (`workflow.run_started`, `thread.run_settled` for `plan-v1`, `plan-review`, `build`, `qa-r1`, `fix-r1`, `qa-r2`, `pr.watch_wake`, `workflow.run_paused`, `workflow.run_ended`).
   - Verify iPhone viewport (`390×844`) and desktop (`1280×800`) render cleanly with zero console/page errors, working project filters, status tabs, card detail sheet, and `/inspect`.
4. **Deliverables:** `SETUP.md` with exact Vercel deploy, `vercel link`, env vars, Keychain + `~/.config/t3-relay/routes.json` snippet, and iPhone Home Screen install instructions. Clean local git commit (no push, no Vercel deploy).
