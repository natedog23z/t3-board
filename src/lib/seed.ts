import type { Board } from "@vercel/board";
import { channelForProject, projectMap } from "./config";
import { ingestEvent, type IngestResult } from "./ingest";
import type { OutboundRelayEvent } from "./relay-types";

/** Nathan's real project IDs; the seed maps them to these channels when the env map doesn't. */
export const SEED_PROJECTS = {
  "crab-dodger": "a5c06baf-2ec9-4e09-9876-6ed02269b794",
  up: "a931b715-234b-41e1-a1c7-e2aaad8878b6",
  prospect: "5d8c7e67-6451-4d3e-8ba4-363bd7513312",
} as const;

type SeedChannel = keyof typeof SEED_PROJECTS;

function seedChannelFor(projectId: string | undefined): string {
  if (projectId && projectMap()[projectId]) return channelForProject(projectId);
  const entry = Object.entries(SEED_PROJECTS).find(([, id]) => id === projectId);
  return entry ? entry[0] : channelForProject(projectId);
}

interface Step {
  type: string;
  minutesAgo: number;
  data?: Record<string, unknown>;
}

function epicEvents(key: string, channel: SeedChannel, runId: string, base: Record<string, unknown>, steps: Step[], now: number): OutboundRelayEvent[] {
  return steps.map((step, i) => ({
    source: "t3-relay",
    machine: "nathans-mac-studio",
    eventId: `seed-${key}-${String(i + 1).padStart(2, "0")}`,
    type: step.type,
    timestamp: new Date(now - step.minutesAgo * 60_000).toISOString(),
    data: { projectId: SEED_PROJECTS[channel], workflowRunId: runId, ...base, ...step.data },
  }));
}

const settled = (minutesAgo: number, step: string, outcome: string, summary: string, extra: Record<string, unknown> = {}): Step => ({
  type: "thread.run_settled",
  minutesAgo,
  data: { step, outcome, summary, threadId: `thr-${step}`, ...extra },
});

/** Realistic sample epics: one running in a QA/fix loop, one blocked, one merged, plus a standalone thread. */
export function seedEvents(now = Date.now()): OutboundRelayEvent[] {
  const crabPr = "https://github.com/natedog23z/crab-dodger/pull/42";
  const crab = epicEvents("crab", "crab-dodger", "wfr_crab_powerups_7f3a", { workflow: "ship-feature" }, [
    { type: "workflow.run_started", minutesAgo: 96, data: { title: "Power-up spawns + combo multiplier", summary: "Add timed power-ups (shield, magnet, slow-mo) and a combo multiplier that decays on hit." } },
    settled(88, "plan-v1", "completed", "Plan: PowerUpSpawner with weighted table, ComboMeter in HUD, persist best combo to localStorage."),
    settled(80, "plan-review", "completed", "Approved with notes: cap simultaneous power-ups at 2; keep slow-mo under 3s."),
    settled(58, "build", "completed", "Implemented spawner, three power-ups, combo HUD. 14 files changed.", {
      prUrl: crabPr,
      prNumber: 42,
      headSha: "3f9c2e1a7b4d",
    }),
    settled(41, "qa-r1", "failed", "2 of 9 browser checks failed: combo resets on pause; magnet pulls coins through walls.", {
      reason: "Combo multiplier resets when the game is paused and resumed.",
    }),
    settled(19, "fix-r1", "completed", "Pause now freezes combo decay; magnet raycasts against walls.", {
      prUrl: crabPr,
      prNumber: 42,
      headSha: "b71d04c9e2f8",
      previewUrl: "https://crab-dodger-git-powerups-natedog23z.vercel.app",
    }),
  ], now);

  const upPr = "https://github.com/natedog23z/up/pull/118";
  const up = epicEvents("up", "up", "wfr_up_billing_2c91", { workflow: "ship-feature" }, [
    { type: "workflow.run_started", minutesAgo: 230, data: { title: "Stripe billing portal + plan upgrades" } },
    settled(214, "plan-v1", "completed", "Plan: Stripe customer portal session route, upgrade/downgrade proration, webhook sync."),
    settled(203, "plan-review", "completed", "Approved."),
    settled(160, "build", "completed", "Portal route, PlanPicker component, webhook handler with idempotency.", {
      prUrl: upPr,
      prNumber: 118,
      headSha: "9a0e33f1c5b2",
    }),
    settled(131, "qa-r1", "completed", "Upgrade, downgrade, and cancel flows pass in Stripe test mode."),
    {
      type: "pr.watch_wake",
      minutesAgo: 118,
      data: { prUrl: upPr, prNumber: 118, headSha: "9a0e33f1c5b2", previewUrl: "https://up-git-billing-portal-natedog23z.vercel.app", outcome: "failed", summary: "CI: 1 failing check (webhook signature e2e)." },
    },
    {
      type: "workflow.needs_input",
      minutesAgo: 112,
      data: {
        step: "ci-checks",
        reason: "Needs STRIPE_WEBHOOK_SECRET in the Vercel preview environment before the webhook e2e check can pass.",
        prUrl: upPr,
        prNumber: 118,
        previewUrl: "https://up-git-billing-portal-natedog23z.vercel.app",
      },
    },
  ], now);

  const prospectPr = "https://github.com/natedog23z/prospect/pull/77";
  const prospect = epicEvents("prospect", "prospect", "wfr_prospect_enrich_5e10", { workflow: "ship-feature" }, [
    { type: "workflow.run_started", minutesAgo: 26 * 60, data: { title: "Lead enrichment pipeline v2" } },
    settled(25.5 * 60, "plan-v1", "completed", "Plan: batch enrichment queue, provider fallbacks, dedupe by domain."),
    settled(25 * 60, "plan-review", "completed", "Approved."),
    settled(23 * 60, "build", "completed", "Queue worker, Clearbit → Apollo fallback, domain dedupe.", { prUrl: prospectPr, prNumber: 77, headSha: "c4e8a1d90b37" }),
    settled(22 * 60, "qa-r1", "completed", "Enriched 500 sample leads; 0 duplicates, 97% match rate."),
    {
      type: "pr.watch_wake",
      minutesAgo: 21 * 60,
      data: { prUrl: prospectPr, prNumber: 77, headSha: "c4e8a1d90b37", previewUrl: "https://prospect-git-enrich-v2-natedog23z.vercel.app", outcome: "passed", summary: "All checks green; preview ready." },
    },
    {
      type: "workflow.run_ended",
      minutesAgo: 20.5 * 60,
      data: { outcome: "merged", merged: true, mergeSha: "e1f20b7c9d44a3c1", prUrl: prospectPr, prNumber: 77, summary: "Squash-merged into main." },
    },
  ], now);

  const hitbox: OutboundRelayEvent[] = [
    {
      source: "t3-relay",
      machine: "nathans-mac-studio",
      eventId: "seed-crab-thread-01",
      type: "thread.run_settled",
      timestamp: new Date(now - 300 * 60_000).toISOString(),
      data: {
        projectId: SEED_PROJECTS["crab-dodger"],
        threadId: "thr_hitbox_fix_91aa",
        title: "Tighten crab hitbox on small screens",
        outcome: "completed",
        summary: "Scaled hitbox with devicePixelRatio; verified at 390×844.",
      },
    },
  ];

  return [...prospect, ...up, ...crab, ...hitbox];
}

/** Runs the seed through the same ingest pipeline the webhook uses (idempotent: re-seeding is a no-op). */
export async function seed(team: Board, now = Date.now()): Promise<IngestResult[]> {
  return ingestEvent(team, { source: "t3-relay", machine: "seed", eventId: `seed-batch-${now}`, type: "relay.batch", timestamp: new Date(now).toISOString(), data: { events: seedEvents(now) } }, { channelFor: seedChannelFor });
}
