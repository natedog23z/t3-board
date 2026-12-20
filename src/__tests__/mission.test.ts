import { board } from "@vercel/board";
import { local } from "@vercel/board/backend-local";
import { expect, it, vi } from "vitest";
import { ingestEvent } from "@/lib/ingest";
import { getEpicDetail, listEpics } from "@/lib/queries";
import { controlRequest } from "@/lib/mission";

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

it("prepares a revision-bound request locally and never embeds authorization", async () => {
  const team = setup();
  const [root] = await ingestEvent(team, event(1));
  const m = (await getEpicDetail(team, root.rootId!))!.mission!;
  expect(controlRequest(m, "steer", "unique", "  slower  ")).toEqual({
    repo: "acme/game", missionId: "orbit", action: "steer", expectedRevision: 1, requestId: "unique", text: "slower",
  });
  expect(controlRequest(m, "stop", "id", "leftover")).not.toHaveProperty("text");
  expect(controlRequest(m, "steer", "id", "  ")).toBeUndefined();
  expect(controlRequest({ ...m, wave: 3 }, "steer", "id", "late")).toBeUndefined();
  expect(controlRequest({ ...m, repo: undefined }, "pause", "id")).toBeUndefined();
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

it("preserves sanitized native telemetry and disables workflow controls", async () => {
  const team = setup();
  const native = "hill/3/12/retry/1/1";
  const [root] = await ingestEvent(team, event(2, { native }));
  const detail = await getEpicDetail(team, root.rootId!);
  expect(detail?.mission?.native).toBe(native);
  expect(controlRequest(detail!.mission!, "pause", "test")).toBeUndefined();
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
