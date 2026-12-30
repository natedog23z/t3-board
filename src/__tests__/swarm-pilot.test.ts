import { board } from "@vercel/board";
import { local } from "@vercel/board/backend-local";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { EpicCard } from "@/components/EpicCard";
import { SwarmMessageBoard } from "@/components/SwarmMessageBoard";
import { SwarmPilotProgress } from "@/components/SwarmPilotProgress";
import { ingestEvent } from "@/lib/ingest";
import { getEpicDetail, listEpics } from "@/lib/queries";
import { SWARM_BOARD_MESSAGE_TYPE, SWARM_PILOT_WORKFLOW } from "@/lib/swarm-pilot";

const setup = () => board({ backend: local({ memory: true }) });
const baseSha = "a".repeat(40);
const candSha = "b".repeat(40);
const w1Sha = "c".repeat(40);

function snapshotEvent(rev: number, fields: Record<string, unknown> = {}, type = "workflow.state_synced") {
  return {
    eventId: `sp-bundle-rev-${rev}`,
    type,
    source: "swarm-pilot",
    machine: "mac-mini",
    timestamp: new Date(Date.UTC(2026, 11, 30, 15, rev)).toISOString(),
    data: {
      workflow: SWARM_PILOT_WORKFLOW,
      workflowRunId: "swarm-pilot:bundle-1",
      repo: "acme/crab-dodger",
      pilotId: "bundle-1",
      topology: "competitive",
      pilotPhase: "running",
      pilotRevision: rev,
      vmUsed: 35,
      vmLeft: 115,
      vmCreates: 3,
      vmMaxCreates: 6,
      boardMessages: 2,
      qaRounds: 0,
      objective: { slug: "js-gzip-bytes", baseline: 227278, direction: "lower", best: 154905, unit: "bytes" },
      workers: [
        { id: "w1", role: "worker-astra", model: "gpt-6.3-astra", state: "returned", score: 158297, sha: w1Sha },
        { id: "w2", role: "worker-opus", model: "claude-opus-5-6", state: "working" },
      ],
      workflowStatus: "running",
      ...fields,
    },
  };
}

function boardMessageEvent(seq: number, fields: Record<string, unknown> = {}) {
  return {
    eventId: `sp-bundle-msg-${seq}`,
    type: SWARM_BOARD_MESSAGE_TYPE,
    source: "swarm-pilot",
    machine: "mac-mini",
    timestamp: new Date(Date.UTC(2026, 11, 30, 15, 10, seq)).toISOString(),
    data: {
      workflow: SWARM_PILOT_WORKFLOW,
      workflowRunId: "swarm-pilot:bundle-1",
      repo: "acme/crab-dodger",
      pilotId: "bundle-1",
      seq,
      from: "w1",
      to: "all",
      kind: "checkpoint",
      files: ["src/steak/model.ts"],
      branch: "t3-swarm-pilot/bundle-1/w1",
      sha: w1Sha,
      body: `checkpoint #${seq}`,
      ...fields,
    },
  };
}

it("ingests Pilot SWARM snapshots and board messages idempotently within the 15-label cap", async () => {
  const team = setup();
  await ingestEvent(team, snapshotEvent(1, { pilotPhase: "deciding", boardMessages: 0 }, "workflow.run_started"));
  const batch = {
    source: "swarm-pilot",
    machine: "mac-mini",
    eventId: "sp-batch-1",
    type: "relay.batch",
    timestamp: new Date(Date.UTC(2026, 11, 30, 15, 12)).toISOString(),
    data: {
      events: [
        boardMessageEvent(1, { kind: "dead-end", sha: null, body: "Aliasing three/src regressed +4.6 KB" }),
        boardMessageEvent(2, { from: "w2", kind: "warning", sha: null, body: "Do not set propertyWriteSideEffects:false" }),
        boardMessageEvent(3, { from: "w1", kind: "checkpoint", sha: w1Sha, body: "158297 bytes (-30.3%)" }),
        snapshotEvent(5, { boardMessages: 3 }),
      ],
    },
  };
  const first = await ingestEvent(team, batch);
  expect(first.every((r) => r.status === "appended" || r.status === "created")).toBe(true);

  // Replaying the same batch produces duplicates and never duplicates board messages.
  const replay = await ingestEvent(team, batch);
  expect(replay.every((r) => r.status === "duplicate")).toBe(true);

  // Delayed older revision is ignored.
  await ingestEvent(team, snapshotEvent(2, { pilotPhase: "paused", boardMessages: 1 }));

  // Final completion snapshot updates status, candidate SHA, compare URL, and QA verdicts.
  const compareUrl = `https://github.com/acme/crab-dodger/compare/${baseSha}...${candSha}`;
  await ingestEvent(
    team,
    snapshotEvent(
      10,
      {
        pilotPhase: "complete",
        outcome: "complete",
        workflowStatus: "completed",
        vmUsed: 123,
        vmLeft: 27,
        vmCreates: 4,
        boardMessages: 3,
        qaRounds: 1,
        qaPassed: true,
        candidateSha: candSha,
        compareUrl,
        objective: { slug: "js-gzip-bytes", baseline: 227278, direction: "lower", best: 145379, unit: "bytes" },
        reviews: { review: "pass", "browser-qa": "pass" },
      },
      "workflow.run_ended",
    ),
  );

  const { epics } = await listEpics(team, { status: "all" });
  expect(epics).toHaveLength(1);
  expect(epics[0]).toMatchObject({
    channel: "crab-dodger",
    title: "Swarm · bundle-1",
    workflow: SWARM_PILOT_WORKFLOW,
    status: "completed",
    sha: candSha,
    compare: compareUrl,
    swarmPilot: {
      id: "bundle-1",
      repo: "acme/crab-dodger",
      topology: "competitive",
      phase: "complete",
      revision: 10,
      vmUsed: 123,
      vmLeft: 27,
      vmCreates: 4,
      vmMaxCreates: 6,
      boardMessages: 3,
      qaRounds: 1,
      qaPassed: true,
      objective: { slug: "js-gzip-bytes", baseline: 227278, direction: "lower", best: 145379, unit: "bytes" },
    },
  });

  const thread = await team.thread(epics[0].id);
  expect(Object.keys(thread.message.labels).length).toBeLessThanOrEqual(15);

  const detail = await getEpicDetail(team, epics[0].id);
  expect(detail?.swarmMessages?.map((m) => [m.seq, m.from, m.kind])).toEqual([
    [1, "w1", "dead-end"],
    [2, "w2", "warning"],
    [3, "w1", "checkpoint"],
  ]);
  expect(detail?.swarmWorkers).toHaveLength(2);
  expect(detail?.swarmReviews).toEqual({ review: "pass", "browser-qa": "pass" });
  // Raw swarm.board_message events stay out of the milestone timeline.
  expect(detail?.timeline.some((e) => e.type === SWARM_BOARD_MESSAGE_TYPE)).toBe(false);
});

it("strips unknown private fields before persisting Pilot SWARM events", async () => {
  const team = setup();
  const [res] = await ingestEvent(
    team,
    snapshotEvent(1, { rawPrompt: "SUPER_SECRET_BRIEF", privateKey: "DO_NOT_STORE", compareUrl: "https://evil.example/x" }),
  );
  const thread = await team.thread(res.rootId!);
  const dump = JSON.stringify(thread);
  expect(dump).not.toContain("SUPER_SECRET_BRIEF");
  expect(dump).not.toContain("DO_NOT_STORE");
  expect(dump).not.toContain("evil.example");
});

it("renders SwarmPilotProgress, EpicCard, and SwarmMessageBoard cleanly", async () => {
  const team = setup();
  await ingestEvent(team, snapshotEvent(1, { boardMessages: 2 }));
  await ingestEvent(team, boardMessageEvent(1, { kind: "warning", body: "Watch WebXR RNG count" }));
  await ingestEvent(team, boardMessageEvent(2, { kind: "checkpoint", sha: w1Sha, body: "154905 bytes (-31.8%)" }));

  const { epics } = await listEpics(team, { status: "all" });
  const detail = (await getEpicDetail(team, epics[0].id))!;
  const now = Date.UTC(2026, 11, 30, 15, 20);

  const cardHtml = renderToStaticMarkup(createElement(EpicCard, { epic: epics[0], now, onOpen: () => {} }));
  expect(cardHtml).toContain("Swarm · bundle-1");
  expect(cardHtml).toContain("competitive");
  expect(cardHtml).toContain("154,905");
  expect(cardHtml).toContain("-31.8%");

  const progressHtml = renderToStaticMarkup(
    createElement(SwarmPilotProgress, { epic: detail, detail: true, workers: detail.swarmWorkers, reviews: { review: "pass" } }),
  );
  expect(progressHtml).toContain("w1");
  expect(progressHtml).toContain("review: pass");

  const boardHtml = renderToStaticMarkup(
    createElement(SwarmMessageBoard, { messages: detail.swarmMessages ?? [], repo: "acme/crab-dodger", now }),
  );
  expect(boardHtml).toContain("Watch WebXR RNG count");
  expect(boardHtml).toContain("154905 bytes");
  expect(boardHtml).toContain(`https://github.com/acme/crab-dodger/commit/${w1Sha}`);
});
