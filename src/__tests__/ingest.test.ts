import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { board, type Board } from "@vercel/board";
import { local } from "@vercel/board/backend-local";
import { getWriter } from "@/lib/board";
import { idempotencyKey, ingestEvent, labelValue, rootPatch } from "@/lib/ingest";
import { getEpicDetail, listEpics, parseFence } from "@/lib/queries";
import { parseRelayEvent } from "@/lib/relay-types";
import { seed } from "@/lib/seed";

const PROJECT = "00000000-0000-4000-8000-000000000001";
let team: Board;
let n = 0;
const t0 = Date.parse("2026-12-01T10:00:00Z");

function ev(type: string, data: Record<string, unknown>, opts: { id?: string; minutes?: number } = {}) {
  n += 1;
  return {
    source: "t3-relay",
    machine: "mac",
    eventId: opts.id ?? `e${n}`,
    type,
    timestamp: new Date(t0 + (opts.minutes ?? n) * 60_000).toISOString(),
    data,
  };
}

async function rootOf(key: string) {
  const posted = await getWriter(team).posted(key);
  return (await team.thread(posted.id, { limit: 500 }));
}

beforeEach(() => {
  team = board({ backend: local({ memory: true }) });
  n = 0;
  process.env.T3_BOARD_PROJECT_MAP = JSON.stringify({ [PROJECT]: "My App", other: "my-api" });
  delete process.env.T3_BOARD_DEFAULT_CHANNEL;
});

afterEach(() => {
  delete process.env.T3_BOARD_PROJECT_MAP;
});

describe("ingest: workflow epics", () => {
  it.each(["synced", "already-up-to-date"])("shows sync-upstream %s as completed in Shipped", async (outcome) => {
    const wf = { projectId: PROJECT, workflowRunId: "sync1", workflow: "sync-upstream" };
    await ingestEvent(team, ev("workflow.run_ended", { ...wf, outcome }));

    expect((await rootOf("wf-sync1")).message.labels.status).toBe("completed");
    const shipped = await listEpics(team, { status: "shipped" });
    expect(shipped.epics).toMatchObject([{ workflow: "sync-upstream", status: "completed" }]);
  });

  it("groups a whole lifecycle under one wf-<runId> root and tracks labels", async () => {
    const wf = { projectId: PROJECT, workflowRunId: "run1", workflow: "ship-feature" };
    const [started] = await ingestEvent(team, ev("workflow.run_started", { ...wf, title: "Power-ups" }));
    expect(started).toMatchObject({ status: "created", channel: "my-app", rootKey: "wf-run1" });

    for (const step of ["plan-v1", "plan-review", "build"]) {
      await ingestEvent(team, ev("thread.run_settled", { ...wf, step, outcome: "completed" }));
    }
    await ingestEvent(team, ev("thread.run_settled", { ...wf, step: "qa-r1", outcome: "failed" }));
    await ingestEvent(team, ev("thread.run_settled", { ...wf, step: "fix-r1", outcome: "completed", prUrl: "https://github.com/a/b/pull/7", headSha: "abcdef12" }));
    await ingestEvent(team, ev("thread.run_settled", { ...wf, step: "qa-r2", outcome: "completed" }));
    await ingestEvent(team, ev("pr.watch_wake", { ...wf, previewUrl: "https://b.vercel.app", prUrl: "https://github.com/a/b/pull/7" }));

    let view = await rootOf("wf-run1");
    expect(view.message.channel).toBe("my-app");
    expect(view.replies).toHaveLength(7);
    expect(view.message.labels).toMatchObject({
      kind: "epic",
      status: "running",
      workflow: "ship-feature",
      run: "run1",
      title: "Power-ups",
      pr: "https://github.com/a/b/pull/7",
      preview: "https://b.vercel.app",
      sha: "abcdef12",
      step: "pr-watch",
      stage: "ci",
      stages: "plan:1,review:1,build:2,qa:2,ci:1",
    });

    await ingestEvent(team, ev("workflow.run_paused", { ...wf, reason: "Waiting on a secret" }));
    view = await rootOf("wf-run1");
    expect(view.message.labels).toMatchObject({ status: "paused", blocker: "Waiting on a secret" });

    await ingestEvent(team, ev("workflow.run_resumed", wf));
    view = await rootOf("wf-run1");
    expect(view.message.labels.status).toBe("running");
    expect(view.message.labels.blocker).toBeUndefined();

    await ingestEvent(team, ev("workflow.run_ended", { ...wf, outcome: "merged", mergeSha: "1234567890" }));
    view = await rootOf("wf-run1");
    expect(view.message.labels).toMatchObject({ status: "merged", sha: "1234567890", stage: "ship:1" });

    // A late event never reverts a terminal status.
    await ingestEvent(team, ev("workflow.run_paused", { ...wf, reason: "late" }));
    view = await rootOf("wf-run1");
    expect(view.message.labels.status).toBe("merged");
  });

  it("stores human markdown plus a parseable t3-event block", async () => {
    const [r] = await ingestEvent(team, ev("thread.run_settled", { projectId: PROJECT, workflowRunId: "r2", step: "build", outcome: "completed", summary: "Built `it`" }, { id: "evt-x" }));
    const view = await team.thread(r!.rootId!);
    const reply = view.replies[0]!;
    expect(reply.text).toContain("**Step settled**");
    expect(reply.text).toContain("```t3-event");
    expect(parseFence(reply.text)).toMatchObject({ eventId: "evt-x", type: "thread.run_settled", data: { step: "build", summary: "Built `it`" } });
  });

  it("is idempotent on duplicate eventIds and duplicate run_started", async () => {
    const start = ev("workflow.run_started", { projectId: PROJECT, workflowRunId: "dup" });
    const step = ev("thread.run_settled", { projectId: PROJECT, workflowRunId: "dup", step: "plan-v1", outcome: "completed" });
    await ingestEvent(team, start);
    await ingestEvent(team, step);
    const again = [...(await ingestEvent(team, start)), ...(await ingestEvent(team, step))];
    expect(again.map((r) => r.status)).toEqual(["duplicate", "duplicate"]);
    const view = await rootOf("wf-dup");
    expect(view.replies).toHaveLength(1);
    expect(view.message.labels.stages).toBe("plan:1");
  });

  it("handles out-of-order events: a step before run_started creates a placeholder root", async () => {
    const wf = { projectId: PROJECT, workflowRunId: "ooo" };
    const step = ev("thread.run_settled", { ...wf, step: "plan-v1", outcome: "completed" }, { minutes: 5 });
    const start = ev("workflow.run_started", { ...wf, title: "Late title", workflow: "ship" }, { minutes: 1 });
    const [first] = await ingestEvent(team, step);
    expect(first!.status).toBe("appended");
    const [second] = await ingestEvent(team, start);
    expect(second!.status).toBe("appended");

    const view = await rootOf("wf-ooo");
    expect(view.replies).toHaveLength(2);
    expect(view.message.labels).toMatchObject({ title: "Late title", workflow: "ship", stage: "plan:1", stages: "plan:1" });
    // The older run_started doesn't move `updated` backwards.
    expect(view.message.labels.updated).toBe(new Date(t0 + 5 * 60_000).toISOString());

    const detail = await getEpicDetail(team, view.message.id);
    expect(detail!.timeline.map((e) => e.type)).toEqual(["workflow.run_started", "thread.run_settled"]);
  });

  it("ignores an older pause that arrives after newer progress", async () => {
    const wf = { projectId: PROJECT, workflowRunId: "old" };
    await ingestEvent(team, ev("thread.run_settled", { ...wf, step: "build", outcome: "completed" }, { minutes: 10 }));
    await ingestEvent(team, ev("workflow.run_paused", { ...wf, reason: "stale" }, { minutes: 3 }));
    const view = await rootOf("wf-old");
    expect(view.message.labels.status).toBe("running");
    expect(view.replies).toHaveLength(2);
  });
});

describe("ingest: channels, threads, batches", () => {
  it("maps projectId → channel and falls back to the default", async () => {
    const [mapped] = await ingestEvent(team, ev("thread.run_settled", { projectId: "other", threadId: "t1", outcome: "completed" }));
    expect(mapped!.channel).toBe("my-api");
    const [fallback] = await ingestEvent(team, ev("thread.run_settled", { projectId: "unknown", threadId: "t2", outcome: "completed" }));
    expect(fallback!.channel).toBe("general");
    process.env.T3_BOARD_DEFAULT_CHANNEL = "Misc Stuff";
    const [custom] = await ingestEvent(team, ev("thread.run_settled", { threadId: "t3", outcome: "completed" }));
    expect(custom!.channel).toBe("misc-stuff");
  });

  it("groups standalone threads under th-<parentThreadId ?? threadId>", async () => {
    await ingestEvent(team, ev("thread.needs_input", { projectId: PROJECT, threadId: "parent", reason: "Which API key?" }));
    await ingestEvent(team, ev("thread.run_settled", { projectId: PROJECT, threadId: "child", parentThreadId: "parent", outcome: "completed" }));
    const view = await rootOf("th-parent");
    expect(view.replies).toHaveLength(2);
    expect(view.message.labels).toMatchObject({ kind: "thread", status: "completed", thread: "parent" });
  });

  it("marks failed standalone threads stopped and stalls paused", async () => {
    await ingestEvent(team, ev("thread.run_settled", { threadId: "f1", outcome: "failed" }));
    expect((await rootOf("th-f1")).message.labels.status).toBe("stopped");
    await ingestEvent(team, ev("relay.stall", { threadId: "f1", stallKind: "no_activity" }));
    expect((await rootOf("th-f1")).message.labels).toMatchObject({ status: "paused", blocker: "stalled: no_activity" });
  });

  it("unwraps relay.batch in order and ignores unknown meta events", async () => {
    const results = await ingestEvent(
      team,
      ev("relay.batch", {
        events: [
          ev("workflow.run_started", { projectId: PROJECT, workflowRunId: "b1" }),
          ev("thread.run_settled", { projectId: PROJECT, workflowRunId: "b1", step: "plan-v1", outcome: "completed" }),
          ev("relay.unknown", { projectId: PROJECT, workflowRunId: "b1" }),
          { nope: true },
        ],
      }),
    );
    expect(results.map((r) => r.status)).toEqual(["created", "appended", "ignored", "invalid"]);
  });

  it("ignores events with nothing to group by", async () => {
    const [r] = await ingestEvent(team, ev("relay.gap", { affectedEventTypes: ["x"] }));
    expect(r).toMatchObject({ status: "ignored" });
  });

  it("writes everything as the t3-relay profile", async () => {
    const [r] = await ingestEvent(team, ev("workflow.run_started", { workflowRunId: "who" }));
    const view = await team.thread(r!.rootId!);
    expect(view.message.author?.handle).toBe("t3-relay");
  });
});

describe("queries + seed", () => {
  it("lists seeded epics across channels with status filters", async () => {
    delete process.env.T3_BOARD_PROJECT_MAP;
    await seed(team);
    const reseed = await seed(team);
    expect(reseed.every((r) => r.status === "duplicate")).toBe(true);

    const active = await listEpics(team, { status: "active" });
    expect(active.epics.map((e) => [e.channel, e.status]).sort()).toEqual([
      ["my-api", "paused"],
      ["my-app", "running"],
    ]);
    const shipped = await listEpics(team, { status: "shipped" });
    expect(shipped.epics.map((e) => [e.channel, e.status]).sort()).toEqual([
      ["my-app", "completed"],
      ["my-worker", "merged"],
    ]);
    expect(active.channels.map((c) => c.path).sort()).toEqual(["my-api", "my-app", "my-worker"]);

    const crab = active.epics.find((e) => e.channel === "my-app")!;
    expect(crab.progress.map((s) => s.state)).toEqual(["completed", "completed", "completed", "active", "pending", "pending"]);
    expect(crab.progress.find((s) => s.stage === "build")!.rounds).toBe(2);
    expect(crab.preview).toMatch(/^https:/);

    const up = active.epics.find((e) => e.channel === "my-api")!;
    expect(up.blocker).toMatch(/STRIPE_WEBHOOK_SECRET/);
    expect(up.pr).toMatch(/pull\/118$/);
    expect(up.progress.find((s) => s.stage === "ci")!.state).toBe("blocked");

    const prospect = shipped.epics.find((e) => e.channel === "my-worker")!;
    expect(prospect.progress.every((s) => s.state === "completed")).toBe(true);
    expect(prospect.sha).toBe("e1f20b7c9d44a3c1");

    const detail = await getEpicDetail(team, prospect.id);
    expect(detail!.timeline).toHaveLength(7);
    expect(detail!.timeline.at(-1)).toMatchObject({ type: "workflow.run_ended", mergeSha: "e1f20b7c9d44a3c1" });

    const onlyUp = await listEpics(team, { status: "all", channel: "my-api" });
    expect(onlyUp.epics).toHaveLength(1);
  });
});

describe("helpers", () => {
  it("builds safe idempotency keys", () => {
    expect(idempotencyKey("wf", "run_1")).toBe("wf-run_1");
    expect(idempotencyKey("evt", "has space/slash")).toMatch(/^evt-[0-9a-f]{40}$/);
  });

  it("sanitizes label values", () => {
    expect(labelValue("a\nb\u0000c")).toBe("a b c");
    expect(labelValue("x".repeat(300))!.length).toBe(256);
    expect(labelValue("   ")).toBeUndefined();
  });

  it("rootPatch keeps epics' terminal status", () => {
    const e = parseRelayEvent(ev("thread.run_settled", { workflowRunId: "z", step: "build" }));
    expect(rootPatch({ status: "merged", updated: "2020-01-01T00:00:00Z" }, e, "epic").set.status).toBeUndefined();
  });

  it("syncs runTitle, steps snapshot, repo channel fallback, and upgrades completed to merged", async () => {
    await ingestEvent(team, ev("thread.run_settled", { projectId: PROJECT, workflowRunId: "run_sync", outcome: "completed" }));
    await ingestEvent(
      team,
      ev("workflow.state_synced", {
        workflowRunId: "run_sync",
        workflow: "run-epic",
        runTitle: "[epic-crab-lb-backend] Global API",
        workflowStatus: "waiting",
        repo: "acme/my-app",
        steps: [
          { name: "plan-v1", status: "completed" },
          { name: "plan-review", status: "completed" },
          { name: "build", status: "completed" },
          { name: "qa-r1", status: "completed" },
          { name: "fix-r1", status: "completed" },
          { name: "qa-r2", status: "running" },
        ],
        prUrl: "https://github.com/acme/my-app/pull/22",
      }),
    );
    const list = await listEpics(team, { status: "active" });
    expect(list.epics[0]).toMatchObject({
      title: "[epic-crab-lb-backend] Global API",
      workflow: "run-epic",
      step: "qa-r2",
      status: "running",
      prNumber: "22",
    });
    expect(list.epics[0]!.progress.find((s) => s.stage === "qa")).toMatchObject({ state: "active", rounds: 2 });

    // Upgrade completed -> merged via state_synced carrying mergeSha
    await ingestEvent(team, ev("workflow.run_ended", { workflowRunId: "run_sync", workflow: "run-epic", outcome: "completed" }));
    await ingestEvent(
      team,
      ev("workflow.state_synced", {
        workflowRunId: "run_sync",
        workflow: "run-epic",
        workflowStatus: "completed",
        outcome: "merged",
        mergeSha: "3a08ce1f34b3602bd3dfce5ebd9bc4ec3c10bb46",
      }),
    );
    const shipped = await listEpics(team, { status: "shipped" });
    expect(shipped.epics[0]).toMatchObject({ status: "merged", sha: "3a08ce1f34b3602bd3dfce5ebd9bc4ec3c10bb46" });

    // Repo fallback channel when projectId is omitted
    await ingestEvent(
      team,
      ev("workflow.state_synced", {
        workflowRunId: "run_repo_only",
        workflow: "run-epic",
        title: "HUD Epic",
        workflowStatus: "waiting",
        repo: "acme/my-app",
        steps: [{ name: "plan-v1", status: "running" }],
      }),
    );
    const all = await listEpics(team, { status: "active", channel: "my-app" });
    expect(all.epics.some((e) => e.title === "HUD Epic")).toBe(true);

    // Stay strictly under Vercel Board's 16-label cap even with all fields set
    await ingestEvent(
      team,
      ev("workflow.run_paused", {
        workflowRunId: "run_repo_only",
        workflow: "run-epic",
        reason: "Needs approval",
        prUrl: "https://github.com/acme/my-app/pull/99",
        previewUrl: "https://my-app-pr-99.vercel.app",
        headSha: "1234567890abcdef1234567890abcdef12345678",
      }),
    );
    const fullRoot = await rootOf("wf-run_repo_only");
    expect(Object.keys(fullRoot.message.labels).length).toBeLessThanOrEqual(15);

    // Re-homes an epic originally created in `general` once a later event supplies repo/projectId
    await ingestEvent(team, ev("workflow.run_started", { workflowRunId: "run_rehome", workflow: "run-epic" }));
    expect((await listEpics(team, { status: "active", channel: "general" })).epics.some((e) => e.runId === "run_rehome")).toBe(true);
    await ingestEvent(
      team,
      ev("workflow.state_synced", {
        workflowRunId: "run_rehome",
        workflow: "run-epic",
        title: "Rehomed Epic",
        workflowStatus: "waiting",
        repo: "acme/my-app",
        model: "claude-opus-5-5",
        where: "boat.dev",
        whereKind: "cloud",
        sandboxId: "bx_up9ak636",
        steps: [
          { name: "plan-v1", status: "completed", kind: "agent", model: "gemini-4-neon", where: "Mac mini", whereKind: "local" },
          { name: "build", status: "running", kind: "agent", model: "claude-opus-5-5", where: "boat.dev", whereKind: "cloud", sandboxId: "bx_up9ak636" },
        ],
      }),
    );
    const rehomedList = await listEpics(team, { status: "active", channel: "my-app" });
    const rehomed = rehomedList.epics.find((e) => e.runId === "run_rehome")!;
    expect(rehomed).toMatchObject({ model: "claude-opus-5-5", where: "boat.dev", whereKind: "cloud" });
    expect((await listEpics(team, { status: "active", channel: "general" })).epics.some((e) => e.runId === "run_rehome")).toBe(false);
    const rehomedDetail = await getEpicDetail(team, rehomed.id);
    expect(rehomedDetail!.steps).toHaveLength(2);
    expect(rehomedDetail!.steps![0]).toMatchObject({ name: "plan-v1", model: "gemini-4-neon", where: "Mac mini", whereKind: "local" });
    expect(rehomedDetail!.steps![1]).toMatchObject({ name: "build", model: "claude-opus-5-5", where: "boat.dev", whereKind: "cloud", sandboxId: "bx_up9ak636" });
    const rehomedRoot = await rootOf("wf-run_rehome");
    expect(Object.keys(rehomedRoot.message.labels).length).toBeLessThanOrEqual(15);

    // Routine save-queue runs are ignored as noise, while failed/paused save-queue still alerts
    const [sqRunning] = await ingestEvent(
      team,
      ev("workflow.state_synced", { workflowRunId: "sq_1", workflow: "save-queue", workflowStatus: "running", title: "Save queue.json" }),
    );
    expect(sqRunning!.status).toBe("ignored");
    const [sqFailed] = await ingestEvent(
      team,
      ev("workflow.run_ended", { workflowRunId: "sq_2", workflow: "save-queue", outcome: "stopped", reason: "git push failed" }),
    );
    expect(sqFailed!.status).toBe("appended");
  });
});
