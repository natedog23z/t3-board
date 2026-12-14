import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { board, type Board } from "@vercel/board";
import { local } from "@vercel/board/backend-local";
import { getWriter, WRITER_PROFILE } from "@/lib/board";
import {
  eventMarkdown,
  ingestEvent,
  MAX_MESSAGE_CHARS,
  messageHasEvent,
  rootPatch,
  rootText,
  type Grouping,
} from "@/lib/ingest";
import { getEpicDetail, listEpics, parseFence, summarize } from "@/lib/queries";
import { parseRelayEvent, type RelayEvent } from "@/lib/relay-types";
import {
  deriveProgress,
  detectPipeline,
  encodeStages,
  endedStatus,
  extractLinks,
  observationsFromLabels,
  progressFromSteps,
  stageForStep,
  swarmRound,
  type WorkflowStepSnapshot,
} from "@/lib/steps";

/* ------------------------------------------------------------------------------------------ */
/* Fixtures                                                                                    */
/* ------------------------------------------------------------------------------------------ */

const PROJECT = "00000000-0000-4000-8000-000000000001";
const RUN = "wf_swarm_pilot_01";
const PUBLISHED = "9f2c4e1a7b3d5f60812a4c6e8b0d2f4a6c8e0b1d";
const COMPARE = `https://github.com/acme/my-app/compare/1111111111111111111111111111111111111111...${PUBLISHED}`;
const t0 = Date.parse("2026-12-10T09:00:00Z");
let team: Board;
let n = 0;

function iso(minutes: number) {
  return new Date(t0 + minutes * 60_000).toISOString();
}

function ev(type: string, data: Record<string, unknown>, opts: { id?: string; minutes?: number } = {}) {
  n += 1;
  return { source: "t3-relay", machine: "mac-mini", eventId: opts.id ?? `sw${n}`, type, timestamp: iso(opts.minutes ?? n), data };
}

/** A step as T3 reports it: verbose enough that the pilot's pretty-printed snapshot blew the cap. */
function step(name: string, status: string, i: number, extra: Record<string, unknown> = {}): WorkflowStepSnapshot & Record<string, unknown> {
  const agent = /^(plan-wave|work\/|wave-qa-r\d+$|stabilize\/)/.test(name);
  return {
    id: `step_${String(i).padStart(3, "0")}_${name.replace(/[^a-z0-9]+/gi, "_")}`,
    name,
    status,
    kind: agent ? "agent" : "step",
    ...(agent
      ? {
          model: "claude-opus-5-5",
          provider: "claude",
          where: name.startsWith("work/") ? "boat.dev" : "Mac mini",
          whereKind: name.startsWith("work/") ? "cloud" : "local",
          ...(name.startsWith("work/") ? { sandboxId: `bx_${name.split("/")[1]}` } : {}),
          threadId: `thread_${String(i).padStart(4, "0")}_${name.replace(/[^a-z0-9]+/gi, "")}`,
        }
      : {}),
    startedAt: iso(i),
    ...(status === "running" ? {} : { endedAt: iso(i + 1) }),
    ...extra,
  };
}

/** The 44-step shape of the first live run-swarm wave (≈18 `snapshot/*` bookkeeping steps). */
function pilotSteps(): ReturnType<typeof step>[] {
  const names: [string, string][] = [
    ["@pool:run-swarm", "completed"],
    ["preflight", "completed"],
    ["snapshot/preflight", "completed"],
    ["vm-ensure/verifier/baseline", "completed"],
    ["baseline", "completed"],
    ["vm-park/verifier/baseline", "completed"],
    ["snapshot/baseline", "completed"],
    ["plan-wave", "completed"],
    ["plan-validate", "completed"],
    ["snapshot/plan", "completed"],
    ["vm-create/slice-a", "completed"],
    ["vm-create/slice-b", "completed"],
    ["snapshot/work/slice-a/a1/start", "completed"],
    ["snapshot/work/slice-b/a1/start", "completed"],
    ["work/slice-a/a1", "completed"],
    ["work/slice-b/a1", "completed"],
    ["snapshot/work/slice-a/a1/pushed", "completed"],
    ["snapshot/work/slice-b/a1/pushed", "completed"],
    ["vm-park/slice-a/a1", "completed"],
    ["vm-park/slice-b/a1", "completed"],
    ["snapshot/land/slice-a/a1/start", "completed"],
    ["land/slice-a/a1", "completed"],
    ["snapshot/land/slice-a/a1/landed", "completed"],
    ["snapshot/land/slice-b/a1/start", "completed"],
    ["land/slice-b/a1", "completed"],
    ["snapshot/land/slice-b/a1/bounced", "completed"],
    ["vm-resume/slice-b/a2", "completed"],
    ["snapshot/work/slice-b/a2/start", "completed"],
    ["work/slice-b/a2", "failed"],
    ["vm-park/slice-b/a2", "completed"],
    ["snapshot/full-verify", "completed"],
    ["wave-full-verify", "completed"],
    ["snapshot/wave-qa-r1/start", "completed"],
    ["wave-qa-r1", "completed"],
    ["snapshot/wave-qa-r1/passed", "completed"],
    ["snapshot/publish", "completed"],
    ["publish", "completed"],
    ["snapshot/published", "completed"],
    ["file-followups", "completed"],
    ["vm-park/verifier/full-verify", "completed"],
    ["vm-destroy/slice-a", "completed"],
    ["vm-destroy/slice-b", "completed"],
    ["snapshot/done", "completed"],
    ["cleanup", "completed"],
  ];
  return names.map(([name, status], i) => step(name, status, i));
}

const wave = { projectId: PROJECT, workflowRunId: RUN, workflow: "run-swarm", title: "[wave-hud] HUD polish wave", repo: "acme/my-app" };

/** A Board that, like hosted Vercel Board, rejects message text over 10,000 characters. */
function strictBoard(inner: Board, opts: { failLabelOnce?: () => boolean } = {}): Board & { texts: string[] } {
  const texts: string[] = [];
  const wrap = (w: Board): Board =>
    new Proxy(w, {
      get(target, prop, receiver) {
        const value = Reflect.get(target, prop, receiver);
        if (prop === "post" || prop === "reply") {
          return async (where: string, msg: { text: string }) => {
            texts.push(msg.text);
            if (msg.text.length > MAX_MESSAGE_CHARS) throw new Error(`HTTP 502 {"ok":false,"error":"ingest failed"} (${msg.text.length} chars)`);
            return (value as (...a: unknown[]) => unknown).call(target, where, msg);
          };
        }
        if (prop === "label" && opts.failLabelOnce?.()) {
          return async () => {
            throw new Error('HTTP 502 {"ok":false,"error":"label failed"}');
          };
        }
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
  const outer = Object.create(inner) as Board & { texts: string[] };
  outer.as = ((...args: Parameters<Board["as"]>) => wrap(inner.as(...args))) as Board["as"];
  outer.texts = texts;
  return outer;
}

async function rootOf(key: string) {
  const posted = await getWriter(team).posted(key);
  return team.thread(posted.id, { limit: 500 });
}

function fenceOf(text: string) {
  const block = parseFence(text);
  expect(block, "message must carry a parseable t3-event block").not.toBeNull();
  return block!;
}

beforeEach(() => {
  team = board({ backend: local({ memory: true }) });
  n = 0;
  process.env.T3_BOARD_PROJECT_MAP = JSON.stringify({ [PROJECT]: "My App" });
  delete process.env.T3_BOARD_DEFAULT_CHANNEL;
});

afterEach(() => {
  delete process.env.T3_BOARD_PROJECT_MAP;
});

/* ------------------------------------------------------------------------------------------ */
/* F4: the 10,000-character cap                                                                */
/* ------------------------------------------------------------------------------------------ */

describe("F4: messages always fit Vercel Board's 10,000-char cap", () => {
  it("the pilot's 44-step snapshot was over the cap pretty-printed (regression fixture sanity)", () => {
    const steps = pilotSteps();
    expect(steps).toHaveLength(44);
    expect(steps.filter((s) => s.name.startsWith("snapshot/"))).toHaveLength(18);
    const legacy = JSON.stringify({ eventId: "x", type: "workflow.state_synced", data: { ...wave, steps } }, null, 2);
    expect(legacy.length).toBeGreaterThan(MAX_MESSAGE_CHARS);
  });

  it("replays the 44-step run-swarm pilot through a strict board without a single 502", async () => {
    const strict = strictBoard(team);
    const steps = pilotSteps();
    const [started] = await ingestEvent(strict, ev("workflow.run_started", { ...wave, steps: steps.slice(0, 2) }, { minutes: 0 }));
    expect(started!.status).toBe("created");

    const midRun: Record<number, Record<string, string>> = {};
    for (let k = 3; k <= 44; k++) {
      const snapshot = steps.slice(0, k).map((s, i) => (i === k - 1 && k < 44 ? { ...s, status: "running", endedAt: undefined } : s));
      const [r] = await ingestEvent(
        strict,
        ev("workflow.state_synced", { ...wave, workflowStatus: "running", summary: `wave step ${k}/44`, steps: snapshot }, { minutes: k }),
      );
      expect(r!.status).toBe("appended");
      if ([16, 22, 32, 34, 37].includes(k)) midRun[k] = { ...(await rootOf(`wf-${RUN}`)).message.labels };
    }

    const [ended] = await ingestEvent(
      strict,
      ev(
        "workflow.run_ended",
        {
          ...wave,
          outcome: "landed",
          goalVerified: true,
          publishedSha: PUBLISHED,
          compareUrl: COMPARE,
          steps,
        },
        { minutes: 50 },
      ),
    );
    expect(ended!.status).toBe("appended");

    // Every message the relay sent fits and carries valid JSON.
    expect(strict.texts.length).toBe(44);
    for (const text of strict.texts) {
      expect(text.length).toBeLessThanOrEqual(MAX_MESSAGE_CHARS);
      fenceOf(text);
    }

    // Progress while running: parallel slices never inflate Build; land/* never moves backwards.
    expect(midRun[16]).toMatchObject({ step: "work/slice-b/a1", stage: "build", stages: "plan:1,build:1" });
    expect(midRun[22]).toMatchObject({ step: "land/slice-a/a1", stage: "verify", stages: "plan:1,build:1,verify:1" });
    expect(midRun[32]).toMatchObject({ step: "wave-full-verify", stage: "verify", stages: "plan:1,build:2,verify:1" });
    expect(midRun[34]).toMatchObject({ step: "wave-qa-r1", stage: "qa" });
    expect(midRun[37]).toMatchObject({ step: "publish", stage: "publish" });

    const root = await rootOf(`wf-${RUN}`);
    expect(root.message.labels).toMatchObject({
      status: "merged",
      workflow: "run-swarm",
      step: "file-followups",
      stage: "publish:1",
      stages: "plan:1,build:2,verify:1,qa:1,publish:1",
      sha: PUBLISHED,
    });
    expect(root.message.labels.blocker).toBeUndefined();
    expect(Object.keys(root.message.labels).length).toBeLessThanOrEqual(15);

    const summary = summarize(root.message, root.replies.length);
    expect(summary.pipeline).toBe("swarm");
    expect(summary.progress.map((p) => `${p.label}:${p.state}${p.rounds > 1 ? `x${p.rounds}` : ""}`).join(" ")).toBe(
      "Plan:completed Build:completedx2 Verify:completed QA:completed Publish:completed",
    );

    const detail = await getEpicDetail(team, root.message.id);
    expect(detail!.compare).toBe(COMPARE);
    expect(detail!.publishedSha).toBe(PUBLISHED);
    expect(detail!.steps!.some((s) => s.name.startsWith("snapshot/"))).toBe(false);
    expect(detail!.steps!.map((s) => s.name)).toContain("land/slice-b/a1");
    expect(detail!.timeline.at(-1)).toMatchObject({ type: "workflow.run_ended", outcome: "landed" });

    expect((await listEpics(team, { status: "active" })).epics).toHaveLength(0);
    expect((await listEpics(team, { status: "shipped" })).epics.map((e) => e.status)).toEqual(["merged"]);
  });

  it("caps an 80-step multi-slice wave with Unicode and a huge summary, keeping JSON valid", () => {
    const slices = Array.from({ length: 12 }, (_, i) => `slice-${String.fromCharCode(97 + i)}-ünïcødé-✨`);
    const steps: ReturnType<typeof step>[] = [];
    let i = 0;
    steps.push(step("plan-wave", "completed", i++), step("plan-validate", "completed", i++));
    for (const s of slices) steps.push(step(`vm-create/${s}`, "completed", i++), step(`snapshot/work/${s}/a1/start`, "completed", i++));
    for (const s of slices) steps.push(step(`work/${s}/a1`, "completed", i++, { note: "日本語のメモ 🚀 ".repeat(20) }));
    for (const s of slices) steps.push(step(`land/${s}/a1`, "completed", i++), step(`snapshot/land/${s}/a1/landed`, "completed", i++));
    while (steps.length < 79) steps.push(step(`snapshot/extra/${steps.length}`, "completed", i++));
    steps.push(step("wave-qa-r1", "running", i++));
    expect(steps).toHaveLength(80);

    const summary = `${"Wave summary with `backticks`, \"quotes\", emoji 🧪🔥 and CJK 漢字. ".repeat(600)}`;
    const event = parseRelayEvent(
      ev("workflow.state_synced", {
        ...wave,
        title: `🚀 ${"Very long wave title ".repeat(40)}`,
        workflowStatus: "running",
        summary,
        reason: "r".repeat(20_000),
        detail: "d".repeat(30_000),
        landedSlices: slices.map((slug) => ({ slug, commitSha: "b".repeat(40), attempts: 1 })),
        steps,
      }),
    );

    const md = eventMarkdown(event);
    expect(md.length).toBeLessThanOrEqual(MAX_MESSAGE_CHARS);
    const block = fenceOf(md);
    expect(block).toMatchObject({ eventId: event.eventId, type: "workflow.state_synced", machine: "mac-mini" });
    const data = block.data as Record<string, unknown>;
    expect(data.workflowRunId).toBe(RUN);
    expect(typeof data.stepsOmitted).toBe("number");
    expect(data.stepsOmitted as number).toBeGreaterThan(0);
    if (Array.isArray(data.steps)) {
      const names = (data.steps as { name: string }[]).map((s) => s.name);
      expect(names.some((s) => s.startsWith("snapshot/"))).toBe(false);
      expect(names).toContain("wave-qa-r1"); // the active step is kept first
    }

    const group: Grouping = { kind: "epic", rootKey: `wf-${RUN}`, groupId: RUN, channel: "my-app" };
    const root = rootText(event, group, true);
    expect(root.length).toBeLessThanOrEqual(MAX_MESSAGE_CHARS);
    expect(fenceOf(root).eventId).toBe(event.eventId);
    expect(messageHasEvent(root, event.eventId)).toBe(true);
  });

  it("prunes steps before prose, keeping active + most recent steps", () => {
    const steps = Array.from({ length: 300 }, (_, i) => step(`work/s${i}/a1`, i === 3 ? "running" : "completed", i));
    const event = parseRelayEvent(ev("workflow.state_synced", { ...wave, summary: "short and kept", steps }));
    const md = eventMarkdown(event);
    expect(md.length).toBeLessThanOrEqual(MAX_MESSAGE_CHARS);
    expect(md).toContain("short and kept");
    const data = fenceOf(md).data as { steps: { name: string }[]; stepsOmitted: number; stepsPruned: number; summary: string };
    expect(data.summary).toBe("short and kept");
    expect(data.steps.length).toBeGreaterThan(3);
    expect(data.steps.length + data.stepsOmitted).toBe(300);
    expect(data.stepsPruned).toBe(data.stepsOmitted);
    const names = data.steps.map((s) => s.name);
    expect(names).toContain("work/s3/a1");
    expect(names).toContain("work/s299/a1");
    expect(names).not.toContain("work/s4/a1");
    // Kept steps stay in workflow order.
    expect(names.indexOf("work/s3/a1")).toBe(0);
  });

  it("leaves small events untouched (compact JSON, nothing dropped)", () => {
    const event = parseRelayEvent(ev("thread.run_settled", { ...wave, step: "work/slice-a/a1", outcome: "completed", steps: pilotSteps().slice(0, 6) }));
    const md = eventMarkdown(event);
    const data = fenceOf(md).data as { steps: unknown[]; stepsOmitted?: number };
    expect(data.steps).toHaveLength(6);
    expect(data.stepsOmitted).toBeUndefined();
    expect(md).not.toContain('"eventId": "'); // compact, not pretty-printed
  });

  it("falls back to a minimal block for absurd payloads (giant arrays, giant ids)", () => {
    const huge = parseRelayEvent(
      ev("workflow.run_ended", {
        ...wave,
        outcome: "landed",
        publishedSha: PUBLISHED,
        blob: Array.from({ length: 5000 }, (_, i) => ({ i, text: "x".repeat(50) })),
        nested: { a: { b: { c: { d: { e: { f: { g: { h: "deep".repeat(5000) } } } } } } } },
      }),
    );
    const md = eventMarkdown(huge);
    expect(md.length).toBeLessThanOrEqual(MAX_MESSAGE_CHARS);
    const block = fenceOf(md);
    expect(block.eventId).toBe(huge.eventId);
    expect(block.data).toMatchObject({ workflowRunId: RUN, outcome: "landed", publishedSha: PUBLISHED });

    const giantId = { ...huge, eventId: "e".repeat(20_000) } as RelayEvent;
    const md2 = eventMarkdown(giantId);
    expect(md2.length).toBeLessThanOrEqual(MAX_MESSAGE_CHARS);
    fenceOf(md2);
    expect(messageHasEvent(md2, giantId.eventId)).toBe(true);
    expect(messageHasEvent(md2, "e".repeat(19_999))).toBe(false);
  });
});

/* ------------------------------------------------------------------------------------------ */
/* F4: root dedup + duplicate-delivery recovery                                                */
/* ------------------------------------------------------------------------------------------ */

describe("F4: root dedup and duplicate recovery", () => {
  it("parses eventIds from both legacy pretty-printed and compact blocks", () => {
    const pretty = "### T\n\n```t3-event\n" + JSON.stringify({ eventId: "e1", type: "workflow.run_started" }, null, 2) + "\n```";
    const compact = "### T\n\n```t3-event\n" + JSON.stringify({ eventId: "e1", type: "workflow.run_started" }) + "\n```";
    for (const text of [pretty, compact]) {
      expect(messageHasEvent(text, "e1")).toBe(true);
      expect(messageHasEvent(text, "e10")).toBe(false);
      expect(messageHasEvent(text, "e")).toBe(false);
    }
  });

  it("treats a re-delivered run_started as a duplicate against a legacy pretty-printed root", async () => {
    const start = ev("workflow.run_started", { ...wave }, { id: "legacy-start", minutes: 0 });
    const legacyText =
      "### Legacy root\n\n**Workflow started**\n\n```t3-event\n" +
      JSON.stringify({ eventId: "legacy-start", type: "workflow.run_started", timestamp: start.timestamp, machine: "mac-mini", data: wave }, null, 2) +
      "\n```";
    await getWriter(team).post("my-app", { text: legacyText, labels: { kind: "epic", run: RUN, status: "running" }, id: `wf-${RUN}` });

    const [r] = await ingestEvent(team, start);
    expect(r!.status).toBe("duplicate");
    expect((await rootOf(`wf-${RUN}`)).replies).toHaveLength(0);

    // A different run_started for the same run is appended, not swallowed.
    const [other] = await ingestEvent(team, ev("workflow.run_started", { ...wave }, { id: "legacy-start-2", minutes: 1 }));
    expect(other!.status).toBe("appended");
  });

  it("treats a re-delivered run_started as a duplicate against a new compact root", async () => {
    const start = ev("workflow.run_started", { ...wave, steps: pilotSteps() }, { id: "compact-start", minutes: 0 });
    const [first] = await ingestEvent(team, start);
    expect(first!.status).toBe("created");
    const root = await rootOf(`wf-${RUN}`);
    expect(root.message.text).toContain('"eventId":"compact-start"');
    const [again] = await ingestEvent(team, start);
    expect(again!.status).toBe("duplicate");
    expect((await rootOf(`wf-${RUN}`)).replies).toHaveLength(0);
  });

  it("repairs terminal labels when run_ended's reply landed but its label write failed", async () => {
    let failNext = false;
    const flaky = strictBoard(team, { failLabelOnce: () => (failNext ? ((failNext = false), true) : false) });
    await ingestEvent(flaky, ev("workflow.run_started", wave, { minutes: 0 }));
    await ingestEvent(flaky, ev("thread.run_settled", { ...wave, step: "plan-wave", outcome: "completed" }, { minutes: 1 }));
    await ingestEvent(flaky, ev("thread.run_settled", { ...wave, step: "work/slice-a/a1", outcome: "completed" }, { minutes: 2 }));
    await ingestEvent(flaky, ev("thread.run_settled", { ...wave, step: "work/slice-a/a2", outcome: "completed" }, { minutes: 3 }));
    const before = (await rootOf(`wf-${RUN}`)).message.labels;
    expect(before).toMatchObject({ status: "running", stages: "plan:1,build:2" });

    const end = ev(
      "workflow.run_ended",
      { ...wave, outcome: "landed", publishedSha: PUBLISHED, compareUrl: COMPARE, goalVerified: true },
      { id: "end-1", minutes: 9 },
    );
    failNext = true;
    await expect(ingestEvent(flaky, end)).rejects.toThrow(/label failed/);
    let root = await rootOf(`wf-${RUN}`);
    expect(root.replies.at(-1)!.text).toContain("Workflow ended");
    expect(root.message.labels.status).toBe("running"); // the wedge: reply landed, labels did not

    const [retry] = await ingestEvent(flaky, end);
    expect(retry!.status).toBe("duplicate");
    root = await rootOf(`wf-${RUN}`);
    expect(root.message.labels).toMatchObject({ status: "merged", sha: PUBLISHED, stages: "plan:1,build:2,publish:1", stage: "publish:1" });
    expect(root.message.labels.blocker).toBeUndefined();
    expect(root.replies.filter((m) => m.text.includes("Workflow ended"))).toHaveLength(1);

    // Further retries are no-ops.
    await ingestEvent(flaky, end);
    expect((await rootOf(`wf-${RUN}`)).message.labels).toMatchObject({ status: "merged", stages: "plan:1,build:2,publish:1" });
  });

  it("never re-increments run-epic rounds when a run_settled retry repairs labels", async () => {
    let failNext = false;
    const flaky = strictBoard(team, { failLabelOnce: () => (failNext ? ((failNext = false), true) : false) });
    const epic = { projectId: PROJECT, workflowRunId: "epic1", workflow: "run-epic" };
    await ingestEvent(flaky, ev("workflow.run_started", epic, { minutes: 0 }));
    const plan = ev("thread.run_settled", { ...epic, step: "plan-v1", outcome: "completed" }, { minutes: 1 });
    await ingestEvent(flaky, plan);
    await ingestEvent(flaky, plan);
    await ingestEvent(flaky, plan);
    expect((await rootOf("wf-epic1")).message.labels.stages).toBe("plan:1");

    const end = ev("workflow.run_ended", { ...epic, outcome: "merged", mergeSha: "abcdef1234567" }, { minutes: 5 });
    failNext = true;
    await expect(ingestEvent(flaky, end)).rejects.toThrow();
    expect((await rootOf("wf-epic1")).message.labels.status).toBe("running");
    await ingestEvent(flaky, end);
    expect((await rootOf("wf-epic1")).message.labels).toMatchObject({ status: "merged", sha: "abcdef1234567", stages: "plan:1,ship:1" });
  });
});

/* ------------------------------------------------------------------------------------------ */
/* F10: SWARM stage progression                                                                */
/* ------------------------------------------------------------------------------------------ */

const swarmStates = (p: ReturnType<typeof deriveProgress>) =>
  p.map((s) => `${s.stage}:${s.state}${s.rounds > 1 ? `x${s.rounds}` : ""}`).join(" ");

function progressLabels(steps: { name: string; status: string }[]): Record<string, string> {
  const snap = progressFromSteps(steps);
  if (!snap) return { workflow: "run-swarm" };
  return { stages: encodeStages(snap.rounds), stage: `${snap.stage}${snap.stepOk === true ? ":1" : snap.stepOk === false ? ":0" : ""}`, step: snap.step!, workflow: "run-swarm" };
}

describe("F10: SWARM stages (Plan → Build → Verify → QA → Publish)", () => {
  it.each([
    ["plan-wave", "plan"],
    ["plan-validate", "plan"],
    ["vm-create/slice-a", "build"],
    ["work/slice-a/a1", "build"],
    ["work/slice-b/a2", "build"],
    ["vm-resume/slice-b/a2", "build"],
    ["land/slice-a/a1", "verify"],
    ["land/stabilize/a1", "verify"],
    ["wave-full-verify", "verify"],
    ["wave-full-verify-r2", "verify"],
    ["baseline", "verify"],
    ["stabilize/a1", "verify"],
    ["vm-resume/stabilize/stabilize", "verify"],
    ["wave-qa-r1", "qa"],
    ["wave-qa-r2", "qa"],
    ["publish", "publish"],
    ["file-followups", "publish"],
  ])("%s → %s", (name, stage) => {
    expect(stageForStep(name, "swarm")).toBe(stage);
  });

  it("ignores bookkeeping steps", () => {
    for (const name of ["snapshot/plan", "@pool:run-swarm", "vm-park/slice-a/a1", "vm-ensure/verifier/baseline", "preflight", "cleanup"]) {
      expect(stageForStep(name, "swarm")).toBeNull();
    }
  });

  it("keeps run-epic mapping unchanged: SWARM step names never map to Review", () => {
    expect(stageForStep("land/slice-a/a1")).toBeNull();
    expect(stageForStep("work/slice-a/a1")).toBeNull();
    expect(stageForStep("plan-review")).toBe("review");
    expect(stageForStep("qa-r2")).toBe("qa");
  });

  it("detects the pipeline from workflow name, steps, or labels", () => {
    expect(detectPipeline({ workflow: "run-swarm" })).toBe("swarm");
    expect(detectPipeline({ workflow: "run-epic" })).toBe("epic");
    expect(detectPipeline({ steps: [{ name: "plan-wave" }] })).toBe("swarm");
    expect(detectPipeline({ step: "land/a/a1" })).toBe("swarm");
    expect(detectPipeline({ stages: "plan:1,build:1,verify:1" })).toBe("swarm");
    expect(detectPipeline({ steps: [{ name: "plan-v1" }, { name: "qa-r1" }] })).toBe("epic");
  });

  it("counts genuine rounds only", () => {
    expect(swarmRound("work/slice-a/a1")).toBe(1);
    expect(swarmRound("work/slice-a/a2")).toBe(2);
    expect(swarmRound("wave-full-verify")).toBe(1);
    expect(swarmRound("wave-full-verify-r2")).toBe(2);
    expect(swarmRound("wave-qa-r3")).toBe(3);
    expect(swarmRound("land/slice-a/a2")).toBe(1);
  });

  it("walks a wave forward without ever moving backwards", () => {
    const seq: [string, string][] = [];
    const states: string[] = [];
    const push = (name: string, status: string) => {
      seq.push([name, status]);
      const steps = seq.map(([n, s]) => ({ name: n, status: s }));
      states.push(swarmStates(deriveProgress(observationsFromLabels(progressLabels(steps)), "running", "swarm")));
    };
    push("baseline", "completed");
    push("plan-wave", "running");
    seq[1]![1] = "completed";
    push("plan-validate", "completed");
    push("work/slice-a/a1", "running");
    push("work/slice-b/a1", "running");
    seq[3]![1] = "completed";
    seq[4]![1] = "completed";
    push("land/slice-a/a1", "running");
    expect(states).toEqual([
      "plan:active build:pending verify:pending qa:pending publish:pending",
      "plan:active build:pending verify:pending qa:pending publish:pending",
      "plan:completed build:active verify:pending qa:pending publish:pending",
      "plan:completed build:active verify:pending qa:pending publish:pending",
      "plan:completed build:active verify:pending qa:pending publish:pending",
      "plan:completed build:completed verify:active qa:pending publish:pending",
    ]);
  });

  it("handles a bounced slice, stabilization and repeated verification", () => {
    const steps = [
      { name: "plan-wave", status: "completed" },
      { name: "plan-validate", status: "completed" },
      { name: "work/slice-a/a1", status: "completed" },
      { name: "work/slice-b/a1", status: "completed" },
      { name: "land/slice-a/a1", status: "completed" },
      { name: "land/slice-b/a1", status: "completed" },
      { name: "vm-resume/slice-b/a2", status: "completed" },
      { name: "work/slice-b/a2", status: "completed" },
      { name: "land/slice-b/a2", status: "completed" },
      { name: "wave-full-verify", status: "completed" },
      { name: "wave-qa-r1", status: "completed" },
      { name: "vm-resume/stabilize/stabilize", status: "completed" },
      { name: "stabilize/a1", status: "completed" },
      { name: "land/stabilize/a1", status: "completed" },
      { name: "wave-full-verify-r2", status: "running" },
    ];
    const snap = progressFromSteps(steps)!;
    expect(snap).toMatchObject({ rounds: { plan: 1, build: 2, verify: 2, qa: 1 }, stage: "verify", step: "wave-full-verify-r2" });
    expect(swarmStates(deriveProgress(observationsFromLabels(progressLabels(steps)), "running", "swarm"))).toBe(
      "plan:completed build:completedx2 verify:activex2 qa:pending publish:pending",
    );
    const qa2 = [...steps.slice(0, -1), { name: "wave-full-verify-r2", status: "completed" }, { name: "wave-qa-r2", status: "running" }];
    expect(swarmStates(deriveProgress(observationsFromLabels(progressLabels(qa2)), "running", "swarm"))).toBe(
      "plan:completed build:completedx2 verify:completedx2 qa:activex2 publish:pending",
    );
  });

  it("does not inflate Build from incremental parallel-slice events", async () => {
    for (const s of ["work/slice-a/a1", "work/slice-b/a1", "work/slice-c/a1"]) {
      await ingestEvent(team, ev("thread.run_settled", { ...wave, step: s, outcome: "completed" }));
    }
    expect((await rootOf(`wf-${RUN}`)).message.labels).toMatchObject({ stages: "build:1", stage: "build:1" });
    await ingestEvent(team, ev("thread.run_settled", { ...wave, step: "land/slice-a/a1", outcome: "completed" }));
    await ingestEvent(team, ev("thread.run_settled", { ...wave, step: "work/slice-b/a2", outcome: "completed" }));
    expect((await rootOf(`wf-${RUN}`)).message.labels.stages).toBe("build:2,verify:1");
    // A baseline check before any wave work is preflight, not progress.
    await ingestEvent(team, ev("thread.run_settled", { workflowRunId: "pre", workflow: "run-swarm", step: "baseline", outcome: "completed" }));
    expect((await rootOf("wf-pre")).message.labels.stages).toBeUndefined();
  });

  it("renders all six run-epic v6 stages once without plan-v2", async () => {
    const steps = ["plan-v1", "plan-review", "build", "qa", "ci", "ship"].map((name) => ({ name, status: "completed" }));
    await ingestEvent(team, ev("workflow.state_synced", {
      projectId: PROJECT, workflowRunId: "epic6", workflow: "run-epic", workflowStatus: "completed", steps,
    }));
    const root = await rootOf("wf-epic6");
    expect(summarize(root.message, 0).progress.map((p) => `${p.label}:${p.state}:${p.rounds}`)).toEqual([
      "Plan:completed:1", "Review:completed:1", "Build:completed:1", "QA:completed:1", "CI:completed:1", "Ship:completed:1",
    ]);
  });

  it("keeps run-epic snapshots and the six-stage bar unchanged", async () => {
    const epic = { projectId: PROJECT, workflowRunId: "epic2", workflow: "run-epic" };
    await ingestEvent(
      team,
      ev("workflow.state_synced", {
        ...epic,
        workflowStatus: "running",
        steps: [
          { name: "@pool:run-epic", status: "completed" },
          { name: "plan-v1", status: "completed" },
          { name: "plan-review", status: "completed" },
          { name: "build", status: "completed" },
          { name: "qa-r1", status: "running" },
        ],
      }),
    );
    const root = await rootOf("wf-epic2");
    expect(root.message.labels).toMatchObject({ stages: "plan:1,review:1,build:1,qa:1", stage: "qa", step: "qa-r1" });
    const summary = summarize(root.message, 0);
    expect(summary.pipeline).toBe("epic");
    expect(summary.progress.map((p) => p.label)).toEqual(["Plan", "Review", "Build", "QA", "CI", "Ship"]);
  });
});

/* ------------------------------------------------------------------------------------------ */
/* F10: SWARM outcomes                                                                       */
/* ------------------------------------------------------------------------------------------ */

describe("F10: SWARM outcomes", () => {
  it("maps outcomes to statuses", () => {
    expect(endedStatus({ outcome: "landed" })).toBe("merged");
    expect(extractLinks({ publishedSha: PUBLISHED.toUpperCase(), headSha: "abcdef1", compareUrl: COMPARE })).toMatchObject({
      sha: PUBLISHED,
      publishedSha: PUBLISHED,
      compare: COMPARE,
    });
  });

  it("a failed wave is terminal and locked against late events", async () => {
    await ingestEvent(team, ev("workflow.run_started", wave, { minutes: 0 }));
    await ingestEvent(team, ev("workflow.run_ended", { ...wave, outcome: "failed", reason: "verification failed" }, { minutes: 10 }));
    let labels = (await rootOf(`wf-${RUN}`)).message.labels;
    expect(labels).toMatchObject({ status: "stopped", blocker: "verification failed" });

    await ingestEvent(team, ev("workflow.run_paused", { ...wave, reason: "late pause" }, { minutes: 20 }));
    await ingestEvent(team, ev("thread.run_settled", { ...wave, step: "work/slice-c/a1", outcome: "completed" }, { minutes: 21 }));
    await ingestEvent(team, ev("workflow.state_synced", { ...wave, workflowStatus: "running" }, { minutes: 22 }));
    labels = (await rootOf(`wf-${RUN}`)).message.labels;
    expect(labels.status).toBe("stopped");
  });

  it("landed from state_synced, and refining an earlier generic completed", async () => {
    await ingestEvent(team, ev("workflow.state_synced", { ...wave, workflowStatus: "completed", outcome: "landed", publishedSha: PUBLISHED }, { minutes: 5 }));
    expect((await rootOf(`wf-${RUN}`)).message.labels).toMatchObject({ status: "merged", sha: PUBLISHED });

    const other = { ...wave, workflowRunId: "run_b" };
    await ingestEvent(team, ev("workflow.state_synced", { ...other, workflowStatus: "completed" }, { minutes: 9 }));
    expect((await rootOf("wf-run_b")).message.labels.status).toBe("completed");
    // The run_ended (older timestamp, delivered late) carries the real outcome.
    await ingestEvent(team, ev("workflow.run_ended", { ...other, outcome: "landed" }, { minutes: 8 }));
    expect((await rootOf("wf-run_b")).message.labels.status).toBe("merged");
  });

  it("merges a verified run-swarm v3 completion with only the published SHA", async () => {
    await ingestEvent(team, ev("workflow.run_started", wave, { minutes: 0 }));
    await ingestEvent(team, ev("workflow.run_ended", {
      ...wave, goalVerified: true, outcome: "landed", publishedSha: PUBLISHED,
    }, { minutes: 10 }));
    const root = await rootOf(`wf-${RUN}`);
    expect(summarize(root.message, root.replies.length)).toMatchObject({ status: "merged", sha: PUBLISHED });
    expect(root.message.labels.blocker).toBeUndefined();
  });

  it("landed ships green with the published SHA", async () => {
    await ingestEvent(team, ev("workflow.run_started", wave, { minutes: 0 }));
    await ingestEvent(team, ev("workflow.run_ended", { ...wave, outcome: "landed", headSha: "abcdef1", publishedSha: PUBLISHED, compareUrl: COMPARE }, { minutes: 10 }));
    const root = await rootOf(`wf-${RUN}`);
    expect(root.message.labels).toMatchObject({ status: "merged", sha: PUBLISHED, stage: "publish:1" });
    const summary = summarize(root.message, root.replies.length);
    expect(summary.progress.every((p) => p.state === "completed")).toBe(true);
    expect(summary.progress).toHaveLength(5);
    expect((await listEpics(team, { status: "shipped" })).epics.map((e) => e.status)).toEqual(["merged"]);
    expect((await listEpics(team, { status: "active" })).epics).toHaveLength(0);
    const detail = await getEpicDetail(team, root.message.id);
    expect(detail).toMatchObject({ compare: COMPARE, publishedSha: PUBLISHED });
  });

  it("rootPatch computes labels from the full event, not the compacted copy", () => {
    const steps = pilotSteps();
    const event = parseRelayEvent(ev("workflow.state_synced", { ...wave, workflowStatus: "running", steps }));
    const patch = rootPatch({}, event, "epic");
    expect(patch.set).toMatchObject({ stages: "plan:1,build:2,verify:1,qa:1,publish:1", step: "file-followups" });
    void WRITER_PROFILE;
  });

  it("Astra blocker regressions: trailing fence dedup, escaped/long-timestamp caps, run-epic file-followups, and terminal/timestamp locks", async () => {
    // 1. Summary quoting an example t3-event fence must not shadow the real trailing fence.
    const quoted = 'Example:\n```t3-event\n{"eventId":"fake-example","type":"x","timestamp":"2026-12-12T00:00:00Z","machine":"m","data":{}}\n```';
    const withQuoted = parseRelayEvent(ev("workflow.run_started", { ...wave, summary: quoted }, { id: "real-evt-1" }));
    const mdQuoted = eventMarkdown(withQuoted);
    expect(messageHasEvent(mdQuoted, "real-evt-1")).toBe(true);
    expect(messageHasEvent(mdQuoted, "fake-example")).toBe(false);

    // 2. Non-embedded root with heavily escaped IDs and event with long accepted timestamp stay <= 10,000 chars with valid JSON.
    const backticks = "`".repeat(1500);
    const escapedEvt = parseRelayEvent(
      ev("workflow.state_synced", { projectId: backticks, workflowRunId: backticks, workflow: backticks }, { id: backticks }),
    );
    const rootOut = rootText(escapedEvt, { kind: "epic", rootKey: "wf-x", groupId: backticks, channel: "c" }, false);
    expect(rootOut.length).toBeLessThanOrEqual(MAX_MESSAGE_CHARS);
    expect(parseFence(rootOut, "t3-root")).not.toBeNull();

    const longTs = "2026-12-12T00:00:00.000Z" + " ".repeat(11_000);
    const longTsEvt = parseRelayEvent({ eventId: "evt-long-ts", type: "workflow.run_ended", timestamp: longTs, machine: "mac", data: { ...wave, outcome: "landed" } });
    const longTsMd = eventMarkdown(longTsEvt);
    expect(longTsMd.length).toBeLessThanOrEqual(MAX_MESSAGE_CHARS);
    expect(parseFence(longTsMd)).not.toBeNull();

    // 3. Explicit run-epic with file-followups stays on the 6-stage epic pipeline (keeps Review and CI).
    expect(detectPipeline({ workflow: "run-epic", step: "file-followups", steps: [{ name: "plan-v1" }, { name: "file-followups" }] })).toBe("epic");
    expect(detectPipeline({ step: "file-followups" })).toBe("epic");

    // 4. Newer generic run_ended must not overwrite stopped or clear its blocker; older snapshot must not reopen paused or erase stages.
    const pRun = { ...wave, workflowRunId: "run_lock" };
    await ingestEvent(team, ev("workflow.run_started", pRun, { minutes: 0 }));
    await ingestEvent(team, ev("workflow.run_ended", { ...pRun, outcome: "failed", reason: "verification failed" }, { minutes: 10 }));
    await ingestEvent(team, ev("workflow.run_ended", { ...pRun, outcome: "completed" }, { minutes: 12 }));
    expect((await rootOf("wf-run_lock")).message.labels).toMatchObject({ status: "stopped", blocker: "verification failed" });

    const sRun = { ...wave, workflowRunId: "run_replay_order" };
    await ingestEvent(team, ev("workflow.state_synced", { ...sRun, workflowStatus: "running", steps: [{ name: "plan-wave", status: "completed" }, { name: "work/a/a1", status: "completed" }, { name: "wave-qa-r1", status: "running" }] }, { minutes: 10 }));
    await ingestEvent(team, ev("workflow.run_paused", { ...sRun, reason: "disk low" }, { minutes: 11 }));
    // Older snapshot replayed out of order (minute 2, running, only plan-wave).
    await ingestEvent(team, ev("workflow.state_synced", { ...sRun, workflowStatus: "running", steps: [{ name: "plan-wave", status: "running" }] }, { minutes: 2 }));
    const replayLabels = (await rootOf("wf-run_replay_order")).message.labels;
    expect(replayLabels.status).toBe("paused");
    expect(replayLabels.stages).toContain("qa:1");
  });
});

describe("SWARM v2 completion", () => {
  const progress = { ...wave, goalStage: 2, goalStages: 2, criteriaPassed: 0, criteriaTotal: 3 };
  it("holds a generic end until an authoritative sync confirms the criteria", async () => {
    await ingestEvent(team, ev("workflow.state_synced", { ...progress, workflowStatus: "running" }));
    await ingestEvent(team, ev("workflow.run_ended", { ...wave, outcome: "completed" }));
    expect((await listEpics(team, { status: "shipped" })).epics).toHaveLength(0);
    await ingestEvent(team, ev("workflow.state_synced", { ...progress, workflowStatus: "completed",
      outcome: "landed", goalVerified: true, criteriaPassed: 3, publishedSha: PUBLISHED }));
    const [item] = (await listEpics(team, { status: "shipped" })).epics;
    expect(item).toMatchObject({ status: "merged", goalProgress: "Stage 2/2 · 3/3 criteria verified" });
  });

  it("corrects an early green result when final evidence is incomplete", async () => {
    await ingestEvent(team, ev("workflow.run_ended", { ...wave, outcome: "landed" }));
    await ingestEvent(team, ev("workflow.state_synced", { ...progress, workflowStatus: "completed", outcome: "landed", goalVerified: false }));
    expect((await rootOf(`wf-${RUN}`)).message.labels.status).toBe("stopped");
    expect((await listEpics(team, { status: "shipped" })).epics).toHaveLength(0);
  });

  it("uses the wave title before workflow metadata arrives", () => {
    expect(detectPipeline({ title: wave.title })).toBe("swarm");
    expect(detectPipeline({ title: wave.title, workflow: "run-epic" })).toBe("epic");
  });
});
