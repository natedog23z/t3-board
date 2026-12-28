import { board } from "@vercel/board";
import { local } from "@vercel/board/backend-local";
import { expect, it, vi } from "vitest";
import { getWriter } from "@/lib/board";
import { ingestEvent } from "@/lib/ingest";
import { getEpicDetail, listEpics } from "@/lib/queries";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { EpicCard } from "@/components/EpicCard";
import { MissionProgress } from "@/components/MissionProgress";

const setup = () => board({ backend: local({ memory: true }) });
const sha = "a".repeat(40);
function event(n: number, fields: Record<string, unknown> = {}, type = "workflow.state_synced") {
  return {
    eventId: "evt" + n, type, source: "t3-relay", machine: "mac-mini",
    timestamp: new Date(Date.UTC(2026, 11, 18, 10, n)).toISOString(),
    data: {
      workflow: "run-mission", workflowRunId: "run-one", workflowStatus: "running", repo: "acme/game",
      missionId: "orbit", missionPhase: "running", missionRevision: n, missionWave: 2, missionMaxWaves: 3,
      vmCreatesLeft: 3, vmMinutesLeft: 40, missionSha: sha, steeringRevision: 1,
      ...fields,
    },
  };
}

it("restores a single parent from a sync, ignoring delayed revisions, replays and internal runs", async () => {
  const team = setup();
  await ingestEvent(team, event(1, {}, "workflow.run_started"));
  const latest = event(5, { missionRevision: 8, missionPhase: "paused" });
  await ingestEvent(team, latest);
  expect((await ingestEvent(team, latest))[0].status).toBe("duplicate");
  await ingestEvent(team, event(7, { outcome: "complete", missionPhase: "complete", workflowStatus: "completed" }, "workflow.run_ended"));
  for (const workflow of ["mission-wave", "mission-control", "mission-reconcile"]) {
    expect((await ingestEvent(team, event(9, { workflow, workflowRunId: workflow })))[0].status).toBe("ignored");
  }
  const { epics } = await listEpics(team, { status: "all" });
  expect(epics).toHaveLength(1);
  expect(epics[0]).toMatchObject({ title: "Mission · orbit", status: "paused", updatedAt: latest.timestamp, sha,
    mission: { id: "orbit", repo: "acme/game", phase: "paused", revision: 8, wave: 2, maxWaves: 3,
      vmCreatesLeft: 3, vmMinutesLeft: 40, steeringRevision: 1 } });
  await ingestEvent(team, event(4, { missionRevision: 9, missionPhase: "final-qa", vmMinutesLeft: 0 }));
  expect(await getEpicDetail(team, epics[0].id)).toMatchObject({ status: "running", mission: { revision: 9, vmMinutesLeft: 0 } });
});

it("omits private fields from persisted prose, structured events and labels", async () => {
  const team = setup();
  const fields = { title: "private", details: "private", reason: "private", steps: [{ name: "private" }], summary: "private",
    steering: "private", rawPrompt: "private", message: "private", missionPhase: "private", missionSha: "private" };
  const [root] = await ingestEvent(team, event(1, fields, "workflow.run_started"));
  await ingestEvent(team, event(2, fields));
  expect(JSON.stringify(await team.thread(root.rootId!))).not.toContain("private");
  expect((await getEpicDetail(team, root.rootId!))?.mission).toBeUndefined();
});

it.each([
  ["complete", "completed"], ["blocked", "stopped"], ["incomplete", "stopped"], ["cancelled", "cancelled"],
])("displays %s from a terminal parent even if the engine completed normally", async (outcome, status) => {
  const team = setup();
  const [root] = await ingestEvent(team, event(3, { workflowStatus: "completed", outcome, missionPhase: outcome }, "workflow.run_ended"));
  await ingestEvent(team, event(4, { missionRevision: 3 }));
  expect((await getEpicDetail(team, root.rootId!))?.status).toBe(status);
});

it("does not treat a bare workflow completion as a verified mission", async () => {
  const team = setup();
  const [root] = await ingestEvent(team, event(2, { workflowStatus: "completed" }, "workflow.run_ended"));
  expect((await getEpicDetail(team, root.rootId!))?.status).toBe("paused");
  await ingestEvent(team, event(3, { missionPhase: "complete", workflowStatus: "completed", outcome: "complete" }));
  expect((await getEpicDetail(team, root.rootId!))?.status).toBe("completed");
});

it("does not let a concurrent older update overwrite a newer snapshot", async () => {
  const team = setup();
  const [root] = await ingestEvent(team, event(1));
  await Promise.all([4, 3, 2].map((revision) => ingestEvent(team, event(revision))));
  expect((await getEpicDetail(team, root.rootId!))?.mission?.revision).toBe(4);
});

it("routes Mission syncs by explicit mapping, then repo, then default", async () => {
  vi.stubEnv("T3_BOARD_PROJECT_MAP", JSON.stringify({ known: "custom", explicit: "general" }));
  vi.stubEnv("T3_BOARD_DEFAULT_CHANNEL", "general");
  try {
    for (const [projectId, expected] of [
      ["mcp:unknown", "game-lab"], [undefined, "game-lab"], ["known", "custom"], ["explicit", "general"],
    ] as const) {
      const team = setup();
      const [result] = await ingestEvent(team, event(1, { projectId, repo: "acme/Game-Lab" }));
      expect(result.channel).toBe(expected);
      expect((await listEpics(team, { status: "active", channel: expected })).epics).toHaveLength(1);
    }
    const team = setup();
    await ingestEvent(team, event(1, { projectId: "unknown", repo: "invalid" }));
    expect((await listEpics(team, { status: "active", channel: "general" })).epics).toHaveLength(1);
    await ingestEvent(team, event(2, { projectId: "unknown", repo: "acme/game-lab" }));
    expect((await listEpics(team, { status: "active", channel: "game-lab" })).epics).toHaveLength(1);
    expect((await listEpics(team, { status: "active", channel: "general" })).epics).toHaveLength(0);
  } finally {
    vi.unstubAllEnvs();
  }
});

it("preserves sanitized native telemetry", async () => {
  const team = setup();
  const native = "hill/3/12/retry/1/1";
  const [root] = await ingestEvent(team, event(2, { native }));
  const detail = await getEpicDetail(team, root.rootId!);
  expect(detail?.mission?.native).toBe(native);
  await ingestEvent(team, event(3, { native: "private capture" }));
  expect(JSON.stringify(await team.thread(root.rootId!))).not.toContain("private capture");
});

it("shows a saved native candidate as stopped, never shipped, after a delayed replay", async () => {
  const team = setup();
  const [root] = await ingestEvent(team, event(5, { native: "idle/42/0/none/1/0", workflowStatus: "stopped",
    missionPhase: "stopped-with-progress", outcome: "stopped-with-progress" }, "workflow.run_ended"));
  await ingestEvent(team, event(4));
  expect(await getEpicDetail(team, root.rootId!)).toMatchObject({
    status: "stopped", sha, mission: { phase: "stopped-with-progress" }, blocker: expect.stringContaining("Candidate saved"),
  });
});

const pr = "https://github.com/acme/game/pull/42";
const compare = `https://github.com/acme/game/compare/${"b".repeat(40)}...${"c".repeat(40)}`;
const v2 = { native: "idle/42/0/none/1/0", publishMode: "pr-auto", itemId: "slice-2.1", qaRounds: 2, qaCapped: false, followUpCount: 0 };
const ended = (n: number, outcome: string, fields: Record<string, unknown> = {}) =>
  event(n, { ...v2, workflowStatus: "completed", missionPhase: outcome, outcome, ...fields }, "workflow.run_ended");
const text = (html: string) => html.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");

it.each([
  ["plan", "Planning · Neon"], ["code", "Coding · Opus"], ["hill", "Hill climb · Astra Persistent"],
  ["review", "Code review · Neon"], ["browser-qa", "Browser QA · Codex"], ["qa", "Review · QA"],
  ["publish", "Publishing"], ["idle", "Coordinator · Astra Persistent"],
])("shows the %s role as %s", async (role, label) => {
  const team = setup();
  const native = `${role}/3/12/none/1/2`;
  const [root] = await ingestEvent(team, event(1, { native }));
  const epic = (await getEpicDetail(team, root.rootId!))!;
  expect(epic.mission?.native).toBe(native);
  expect(text(renderToStaticMarkup(createElement(MissionProgress, { epic })))).toContain(`${label} · 2 active`);
});

it.each([["publishing", "Publishing"], ["awaiting-ci", "Waiting for CI"]])("keeps %s running", async (missionPhase, step) => {
  const team = setup();
  const [root] = await ingestEvent(team, event(1, { ...v2, missionPhase }));
  expect(await getEpicDetail(team, root.rootId!)).toMatchObject({ status: "running", step });
});

it.each([
  ["landed", "completed", "Landed", undefined, { publishedSha: "c".repeat(40), compareUrl: compare }, "c"],
  ["merged", "merged", "Merged", undefined, { mergeSha: "d".repeat(40), publishedSha: "c".repeat(40), prUrl: pr, prNumber: 42 }, "d"],
  ["ready-for-owner", "completed", "PR ready", "PR ready for owner merge on GitHub.", { prUrl: pr, prNumber: 42 }, "a"],
  ["qa-p0-blocker", "stopped", "Stopped", "QA stopped at round 3 with unresolved P0 blocker. Inspect in T3.",
    { workflowStatus: "stopped", qaRounds: 3, qaCapped: true }, "a"],
])("maps %s to a %s card", async (outcome, status, badge, blocker, fields, shaChar) => {
  const team = setup();
  const [root] = await ingestEvent(team, ended(5, outcome, fields));
  await ingestEvent(team, event(4, v2));
  const epic = (await getEpicDetail(team, root.rootId!))!;
  expect(epic).toMatchObject({ status, sha: shaChar.repeat(40), mission: { phase: outcome } });
  expect(epic.blocker).toBe(blocker);
  expect(epic.timeline.find((entry) => entry.outcome)?.ok).toBe(status !== "stopped");
  const html = renderToStaticMarkup(createElement(EpicCard, { epic, now: Date.now(), onOpen: () => {} }));
  expect(text(html)).toContain(`${badge} game`);
  if ("prUrl" in fields) expect(html).toContain(`href="${pr}"`);
  if ("compareUrl" in fields) expect(html).toContain(`href="${compare}"`);
  if (outcome === "qa-p0-blocker") expect(html).not.toContain("0 P0");
});

it.each(["landed", "merged", "ready-for-owner"])("does not show an unproven %s as shipped", async (outcome) => {
  for (const fields of [{ missionSha: undefined }, { missionPhase: "publishing" }]) {
    const team = setup();
    const [root] = await ingestEvent(team, ended(2, outcome, fields));
    expect((await getEpicDetail(team, root.rootId!))?.status).toBe("paused");
  }
});

it("moves a ready PR to merged once a newer revision confirms it", async () => {
  const team = setup();
  const [root] = await ingestEvent(team, ended(3, "ready-for-owner", { prUrl: pr }));
  await ingestEvent(team, ended(4, "merged", { mergeSha: "d".repeat(40) }));
  const epic = await getEpicDetail(team, root.rootId!);
  expect(epic).toMatchObject({ status: "merged", pr, prNumber: "42", sha: "d".repeat(40) });
  expect(epic?.blocker).toBeUndefined();
});

it.each([
  [{ qaRounds: 2, qaCapped: false, followUpCount: 0 }, "QA round 2/3"],
  [{ qaRounds: 3, qaCapped: true, followUpCount: 2 }, "QA capped (0 P0) · 2 follow-ups"],
  [{ qaRounds: 1, qaCapped: false, followUpCount: 1 }, "QA round 1/3 · 1 follow-up"],
])("shows QA progress %j", async (fields, expected) => {
  const team = setup();
  const [root] = await ingestEvent(team, event(1, { ...v2, ...fields }));
  const epic = (await getEpicDetail(team, root.rootId!))!;
  expect(epic.mission).toMatchObject({ ...fields, publishMode: "pr-auto", itemId: "slice-2.1" });
  expect(epic.timeline.at(-1)?.summary).toContain(expected);
  const html = text(renderToStaticMarkup(createElement(MissionProgress, { epic, detail: true })));
  for (const part of [expected, "Item slice-2.1", "PR, auto-merge"]) expect(html).toContain(part);
});

it("drops malformed v2 fields without losing the snapshot", async () => {
  const team = setup();
  const [root] = await ingestEvent(team, event(1, {
    publishMode: "private", itemId: "private;item", qaRounds: 4, qaCapped: "private", followUpCount: 201, prNumber: -1,
    prUrl: "https://github.com/other/repo/pull/42", compareUrl: "https://github.com/other/repo/compare/" + `${sha}...${sha}`,
    publishedSha: "private", mergeSha: "A".repeat(40),
  }));
  const epic = await getEpicDetail(team, root.rootId!);
  expect(epic).toMatchObject({ status: "running", sha, mission: { revision: 1 } });
  for (const key of ["publishMode", "itemId", "qaRounds", "qaCapped", "followUpCount"] as const) expect(epic?.mission?.[key]).toBeUndefined();
  expect([epic?.pr, epic?.compare]).toEqual([undefined, undefined]);
  const stored = JSON.stringify(await team.thread(root.rootId!));
  for (const leaked of ["private", "qaRounds", "followUpCount", "prNumber", "mergeSha"]) expect(stored).not.toContain(leaked);
});

it("keeps the fullest possible card within 15 labels of 256 characters", async () => {
  const team = setup();
  const max = Number.MAX_SAFE_INTEGER;
  const repo = `${"o".repeat(39)}/${"r".repeat(100)}`;
  const full = { ...v2, native: "browser-qa/999999/999999/cleanup/1/9", itemId: "i".repeat(64), qaRounds: 3, qaCapped: false, followUpCount: 200,
    missionId: "m".repeat(40), repo, missionWave: max, missionMaxWaves: max, vmCreatesLeft: max, vmMinutesLeft: max, steeringRevision: max };
  const compareUrl = compare.replace("acme/game", repo);
  const prUrl = pr.replace("acme/game", repo);
  // Starting without a repo parks the card in the default channel, so it later needs a `chan` label too.
  const [root] = await ingestEvent(team, event(2, { ...full, repo: "invalid" }));
  await ingestEvent(team, event(3, { ...full, compareUrl }));
  expect((await team.thread(root.rootId!)).message.labels).toMatchObject({ compare: compareUrl, chan: "r".repeat(100) });
  await ingestEvent(team, event(4, { ...full, compareUrl, prUrl, workflowStatus: "paused", missionRevision: max - 1 }));
  const { labels } = (await team.thread(root.rootId!)).message;
  expect(labels).toMatchObject({ pr: prUrl, blocker: expect.any(String), sha });
  expect(labels.compare).toBeUndefined();
  expect(Object.keys(labels)).toHaveLength(15);
  for (const value of Object.values(labels)) expect(value.length).toBeLessThanOrEqual(256);
  expect(await getEpicDetail(team, root.rootId!)).toMatchObject({ pr: prUrl, compare: compareUrl, mission: { itemId: full.itemId, followUpCount: 200 } });
});

it("still renders historical workflow Mission labels, read-only", async () => {
  const team = setup();
  const root = await getWriter(team).post("general", { text: "### Mission · orbit", labels: { kind: "epic", run: "old", workflow: "run-mission",
    status: "completed", repo: "acme/game", mid: "orbit", title: "Mission · orbit", mphase: "complete", step: "Goal verified", mission: "8/2/3/1/40/1", sha } });
  const epic = (await getEpicDetail(team, root.id))!;
  expect(epic).toMatchObject({ status: "completed", mission: { revision: 8, wave: 2, maxWaves: 3, steeringRevision: 1 } });
  const html = renderToStaticMarkup(createElement(MissionProgress, { epic, detail: true }));
  expect(text(html)).toContain("Wave 2 of 3");
  expect(html).not.toMatch(/mission-control|<button|QA|undefined/);
});
