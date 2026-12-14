import { describe, expect, it } from "vitest";
import {
  decodeStages,
  deriveProgress,
  encodeStages,
  endedStatus,
  extractLinks,
  normalizeStatus,
  observationForEvent,
  observationsFromLabels,
  progressFromSteps,
  stageForStep,
  type StepObservation,
} from "@/lib/steps";

const states = (p: ReturnType<typeof deriveProgress>) => p.map((s) => `${s.stage}:${s.state}${s.rounds > 1 ? `x${s.rounds}` : ""}`).join(" ");
const settled = (step: string, outcome = "completed") => observationForEvent({ type: "thread.run_settled", data: { step, outcome } })!;

describe("stageForStep", () => {
  it.each([
    ["plan-v1", "plan"],
    ["plan-v2", "plan"],
    ["planning", "plan"],
    ["spec", "plan"],
    ["plan-review", "review"],
    ["plan_review", "review"],
    ["code-review", "review"],
    ["review", "review"],
    ["build", "build"],
    ["implement", "build"],
    ["fix-r1", "build"],
    ["fix-r2", "build"],
    ["qa-r1", "qa"],
    ["browser-qa", "qa"],
    ["verify", "qa"],
    ["ci", "ci"],
    ["pr-open", "ci"],
    ["ready-to-merge", "ci"],
    ["checks", "ci"],
    ["ship", "ship"],
    ["merge", "ship"],
    ["done", "ship"],
  ])("%s → %s", (step, stage) => {
    expect(stageForStep(step)).toBe(stage);
  });

  it("returns null for unknown or empty steps", () => {
    expect(stageForStep("lunch")).toBeNull();
    expect(stageForStep(undefined)).toBeNull();
  });
});

describe("observationForEvent", () => {
  it("maps pr.watch_wake to CI and successful run_ended to Ship", () => {
    expect(observationForEvent({ type: "pr.watch_wake", data: {} })).toEqual({ stage: "ci", ok: undefined });
    expect(observationForEvent({ type: "workflow.run_ended", data: { outcome: "merged" } })).toEqual({ stage: "ship", ok: true });
    expect(observationForEvent({ type: "workflow.run_ended", data: { outcome: "completed" } })).toEqual({ stage: "ship", ok: true });
  });

  it("treats a settled step as done unless its outcome failed", () => {
    expect(settled("build")).toEqual({ stage: "build", ok: true });
    expect(settled("qa-r1", "failed")).toEqual({ stage: "qa", ok: false });
  });

  it("treats needs_input as in progress", () => {
    expect(observationForEvent({ type: "workflow.needs_input", data: { step: "qa-r2" } })).toEqual({ stage: "qa", ok: undefined });
  });
});

describe("endedStatus", () => {
  it("keeps legacy cards and unsuccessful outcomes terminal even with a SHA", () => {
    expect(normalizeStatus("partial")).toBe("stopped");
    expect(endedStatus({ outcome: "partial-land", mergeSha: "abc1234" })).toBe("stopped");
    expect(endedStatus({ outcome: "failed", mergeSha: "abc1234" })).toBe("stopped");
  });

  it("completes both sync-upstream outcomes", () => {
    expect(endedStatus({ outcome: "synced" })).toBe("completed");
    expect(endedStatus({ outcome: "already-up-to-date" })).toBe("completed");
  });

  it("preserves run-epic owner handoffs", () => {
    expect(endedStatus({ outcome: "ready-for-owner" })).toBe("completed");
    expect(endedStatus({ outcome: "needs-owner-review" })).toBe("completed");
  });

  it("derives merged / cancelled / stopped / completed", () => {
    expect(endedStatus({ outcome: "merged" })).toBe("merged");
    expect(endedStatus({ merged: true })).toBe("merged");
    expect(endedStatus({ mergeSha: "abc1234" })).toBe("merged");
    expect(endedStatus({ outcome: "canceled" })).toBe("cancelled");
    expect(endedStatus({ outcome: "failed" })).toBe("stopped");
    expect(endedStatus({ outcome: "aborted" })).toBe("stopped");
    expect(endedStatus({})).toBe("completed");
  });
});

describe("deriveProgress", () => {
  const loop: StepObservation[] = [settled("plan-v1"), settled("plan-review"), settled("build"), settled("qa-r1", "failed"), settled("fix-r1")];

  it("starts at Plan when nothing has happened", () => {
    expect(states(deriveProgress([], "running"))).toBe("plan:active review:pending build:pending qa:pending ci:pending ship:pending");
  });

  it("moves to the next stage after a step settles", () => {
    expect(states(deriveProgress([settled("plan-v1")], "running"))).toBe("plan:completed review:active build:pending qa:pending ci:pending ship:pending");
  });

  it("handles a QA → fix loop with round counts", () => {
    expect(states(deriveProgress(loop, "running"))).toBe("plan:completed review:completed build:completedx2 qa:active ci:pending ship:pending");
    const r2 = [...loop, settled("qa-r2")];
    expect(states(deriveProgress(r2, "running"))).toBe("plan:completed review:completed build:completedx2 qa:completedx2 ci:active ship:pending");
  });

  it("marks a failed QA round as failed while running", () => {
    const p = deriveProgress(loop.slice(0, 4), "running");
    expect(p.find((s) => s.stage === "qa")?.state).toBe("failed");
  });

  it("blocks the current stage while paused", () => {
    const obs = [...loop, settled("qa-r2"), observationForEvent({ type: "pr.watch_wake", data: {} })!];
    expect(states(deriveProgress(obs, "paused"))).toBe("plan:completed review:completed build:completedx2 qa:completedx2 ci:blocked ship:pending");
  });

  it("completes every stage once merged", () => {
    const p = deriveProgress([...loop, observationForEvent({ type: "workflow.run_ended", data: { outcome: "merged" } })!], "merged");
    expect(p.every((s) => s.state === "completed")).toBe(true);
    expect(p.find((s) => s.stage === "build")?.rounds).toBe(2);
  });

  it("fails the current stage when stopped", () => {
    expect(states(deriveProgress([settled("plan-v1"), settled("plan-review"), observationForEvent({ type: "workflow.needs_input", data: { step: "build" } })!], "stopped"))).toBe(
      "plan:completed review:completed build:failed qa:pending ci:pending ship:pending",
    );
  });
});

describe("label encoding", () => {
  it("round-trips stage rounds", () => {
    expect(encodeStages({ plan: 2, qa: 1, build: 0 })).toBe("plan:2,qa:1");
    expect(decodeStages("plan:2,qa:1,bogus:3,ci:x")).toEqual({ plan: 2, qa: 1 });
  });

  it("rebuilds the same progress from root labels", () => {
    const labels = { stages: "plan:1,review:1,build:2,qa:1", step: "fix-r1", stage: "build", stepok: "1" };
    expect(states(deriveProgress(observationsFromLabels(labels), "running"))).toBe(
      "plan:completed review:completed build:completedx2 qa:active ci:pending ship:pending",
    );
  });
});

describe("extractLinks", () => {
  it("pulls PR, preview, and SHAs, preferring the merge SHA", () => {
    expect(
      extractLinks({ prUrl: "https://github.com/a/b/pull/42", previewUrl: "https://b.vercel.app", headSha: "ABCDEF1234", mergeSha: "1234567abc" }),
    ).toEqual({ pr: "https://github.com/a/b/pull/42", prNumber: "42", preview: "https://b.vercel.app", headSha: "abcdef1234", mergeSha: "1234567abc", sha: "1234567abc" });
  });

  it("drops unsafe URLs and malformed SHAs", () => {
    expect(extractLinks({ prUrl: "javascript:alert(1)", previewUrl: "not a url", headSha: "zzz" })).toEqual({});
  });
});

describe("progressFromSteps", () => {
  it("computes exact rounds and active step from T3 workflow steps", () => {
    const snap = progressFromSteps([
      { name: "@pool:run-epic", status: "completed" },
      { name: "preflight", status: "completed" },
      { name: "plan-v1", status: "completed" },
      { name: "plan-review", status: "completed" },
      { name: "plan-v2", status: "completed" },
      { name: "build", status: "completed" },
      { name: "track-vms-init", status: "completed" },
      { name: "qa-r1", status: "completed" },
      { name: "fix-r1", status: "completed" },
      { name: "qa-r2", status: "running" },
    ]);
    expect(snap).toEqual({
      rounds: { plan: 2, review: 1, build: 2, qa: 2 },
      stage: "qa",
      step: "qa-r2",
      stepOk: undefined,
    });
    const labels = { stages: encodeStages(snap!.rounds), stage: snap!.stage, step: snap!.step };
    expect(states(deriveProgress(observationsFromLabels(labels), "running"))).toBe(
      "plan:completedx2 review:completed build:completedx2 qa:activex2 ci:pending ship:pending",
    );
  });
});
