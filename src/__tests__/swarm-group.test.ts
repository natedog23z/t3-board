import { createHmac } from "node:crypto";
import { board, type Board } from "@vercel/board";
import { local } from "@vercel/board/backend-local";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GET } from "@/app/api/swarm-feed/route";
import { POST } from "@/app/api/t3-relay/route";
import { EpicCard } from "@/components/EpicCard";
import { swarmPods } from "@/components/SwarmPodStrip";
import { getBoard, getWriter } from "@/lib/board";
import { swarmTeamTokens } from "@/lib/config";
import { idempotencyKey, ingestEvent, MAX_MESSAGE_CHARS, rootPatch } from "@/lib/ingest";
import { getEpicDetail, listEpics } from "@/lib/queries";
import { parseRelayEvent } from "@/lib/relay-types";
import { readSwarmFeed } from "@/lib/swarm-feed";
import { publicSwarmPilotEvent, readSwarmPilot, SWARM_BOARD_MESSAGE_TYPE } from "@/lib/swarm-pilot";

const LEAD = "crab-opt-1";
const START = "a".repeat(40);
const SHA = "c".repeat(40);
const T0 = Date.UTC(2026, 11, 30, 15);
const SECRETS = { nate: "secret-nate", brock: "secret-brock", maya: "secret-maya" };
const LEGACY = "legacy-shared";

const charter = (id: string, fields: Record<string, unknown> = {}) => ({
  id,
  repo: "acme/crab-dodger",
  branch: "main",
  start: START,
  bootRef: `t3-swarm-pilot/${id}/start`,
  topology: "competitive",
  goal: "Raise steps/sec",
  exclusions: "None",
  criteria: ["score improves"],
  scope: ["src"],
  objective: { slug: "steps", baseline: 100, direction: "higher", command: "npm run bench", samples: 5, aggregation: "median", tolerance: 1 },
  vmSize: "small",
  verifyLocation: "boat",
  deadline: "2026-12-30T22:30:00Z",
  ...fields,
});

interface Opts {
  group?: string | null;
  id?: string;
  at?: number;
  projectId?: string;
}

function envelope(type: string, pilotId: string, eventId: string, at: number, group: string | null, data: Record<string, unknown>) {
  return {
    eventId,
    type,
    source: "swarm-pilot",
    machine: "mac-mini",
    timestamp: new Date(T0 + at * 60_000).toISOString(),
    data: {
      workflow: "swarm-pilot",
      workflowRunId: `swarm-pilot:${pilotId}`,
      repo: "acme/crab-dodger",
      pilotId,
      ...(group ? { swarmGroup: group } : {}),
      ...data,
    },
  };
}

function snap(pilotId: string, rev: number, fields: Record<string, unknown> = {}, opts: Opts & { type?: string } = {}) {
  const { group = LEAD, at = rev } = opts;
  return envelope(opts.type ?? (rev === 0 ? "workflow.run_started" : "workflow.state_synced"), pilotId, opts.id ?? `sp-${pilotId}-rev-${rev}`, at, group, {
    ...(opts.projectId ? { projectId: opts.projectId } : {}),
    topology: "competitive",
    pilotPhase: rev === 0 ? "deciding" : "running",
    pilotRevision: rev,
    vmUsed: 1,
    vmLeft: 99,
    vmCreates: 1,
    vmMaxCreates: 6,
    boardMessages: 0,
    objective: { slug: "steps", baseline: 100, direction: "higher" },
    workflowStatus: "running",
    ...(rev === 0 && pilotId === group ? { swarmCharter: charter(group) } : {}),
    ...fields,
  });
}

function msg(pilotId: string, seq: number, fields: Record<string, unknown> = {}, opts: Opts = {}) {
  const { group = LEAD, at = seq } = opts;
  return envelope(SWARM_BOARD_MESSAGE_TYPE, pilotId, opts.id ?? `sp-${pilotId}-msg-${seq}`, at, group, {
    seq,
    from: "w1",
    to: "all",
    kind: "warning",
    files: ["src/a.ts"],
    branch: `t3-swarm-pilot/${pilotId}/w1`,
    sha: SHA,
    body: `message ${seq}`,
    ...fields,
  });
}

let team: Board;
const as = (ownerHandle: string | undefined, event: unknown, on: Board = team) => ingestEvent(on, event, { ownerHandle });
const refused = (status: number) => expect.objectContaining({ status });
const feedOf = async (group = LEAD, query: { after?: string; limit?: number } = {}) =>
  (await readSwarmFeed(team, { group, self: "nate", limit: 100, ...query }))!;
const bridgedIds = async (group = LEAD) => (await feedOf(group)).messages.map((m) => m.eventId);

/** `target`, recording the name of every Board call in `calls`. */
function counted(target: Board, calls: string[]): Board {
  return new Proxy(target, {
    get(t, key) {
      if (key === "as") return (...args: Parameters<Board["as"]>) => counted(t.as(...args), calls);
      const value = Reflect.get(t, key, t);
      if (typeof value !== "function") return value;
      return (...args: unknown[]) => (calls.push(String(key)), value.apply(t, args));
    },
  });
}

/** A two-pod group: Nate leads crab-opt-1, Brock is its guest. */
async function pair() {
  await as("nate", snap(LEAD, 0));
  await as("brock", snap(`${LEAD}-brock`, 0));
}

beforeEach(() => {
  team = board({ backend: local({ memory: true }) });
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("HTTP auth", () => {
  beforeEach(() => {
    vi.stubEnv("BOARD_LOCAL", "1");
    vi.stubEnv("BOARD_LOCAL_MEMORY", "1");
    vi.stubEnv("T3_RELAY_WEBHOOK_SECRET", LEGACY);
    vi.stubEnv("T3_SWARM_TEAM_TOKENS", JSON.stringify(Object.fromEntries(Object.entries(SECRETS).map(([h, s]) => [s, h]))));
    delete (globalThis as { __t3Board?: unknown }).__t3Board;
    vi.spyOn(console, "error").mockImplementation(() => {});
  });

  const post = (bearer: string, body: unknown, key = bearer) => {
    const raw = JSON.stringify(body);
    return POST(
      new Request("https://board.example/api/t3-relay", {
        method: "POST",
        body: raw,
        headers: { authorization: `Bearer ${bearer}`, "x-relay-signature": `sha256=${createHmac("sha256", key).update(raw).digest("hex")}` },
      }),
    );
  };
  const get = (query: string, bearer?: string) =>
    GET(new Request(`https://board.example/api/swarm-feed${query}`, { headers: bearer ? { authorization: `Bearer ${bearer}` } : {} }));

  it("verifies the HMAC with the matched team secret and stamps its handle over the client's", async () => {
    const res = await post(SECRETS.nate, snap(LEAD, 0, { ownerHandle: "brock" }));
    expect(res.status).toBe(200);
    const feed = await (await get(`?group=${LEAD}`, SECRETS.brock)).json();
    expect(feed).toMatchObject({ ok: true, self: "brock", charter: { leadHandle: "nate" }, pods: [{ handle: "nate", role: "lead" }] });

    expect((await post(SECRETS.nate, snap(LEAD, 1), SECRETS.brock)).status).toBe(401);
    expect((await post(SECRETS.nate, snap(LEAD, 1), LEGACY)).status).toBe(401);
    expect((await post("nope", snap(LEAD, 1))).status).toBe(401);
  });

  it("keeps the shared secret working for solo swarms, and out of grouped ones", async () => {
    expect((await post(LEGACY, snap("solo-1", 0, {}, { group: null }))).status).toBe(200);
    const res = await post(LEGACY, snap(LEAD, 0));
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ ok: false, error: "team token required" });
  });

  it("accepts team tokens with no shared secret configured", async () => {
    vi.stubEnv("T3_RELAY_WEBHOOK_SECRET", "");
    expect((await post(SECRETS.nate, snap(LEAD, 0))).status).toBe(200);
    vi.stubEnv("T3_SWARM_TEAM_TOKENS", "");
    expect((await post(SECRETS.nate, snap(LEAD, 0))).status).toBe(503);
  });

  it("answers 403 for the whole batch, writing none of it, when one event names someone else's pod", async () => {
    await post(SECRETS.nate, snap(LEAD, 0));
    const events = [snap(`${LEAD}-brock`, 0), msg(LEAD, 1)];
    const batch = { ...msg(LEAD, 9), eventId: "batch", type: "relay.batch", data: { events } };
    expect((await post(SECRETS.brock, batch)).status).toBe(403);
    expect((await listEpics(getBoard(), { status: "all" })).epics.map((e) => e.title)).toEqual([`Swarm · ${LEAD}`]);
  });

  it("GET /api/swarm-feed: whoami, 401, 403, 400 and 404", async () => {
    const whoami = await get("", SECRETS.brock);
    expect(whoami.status).toBe(200);
    expect(await whoami.json()).toEqual({ ok: true, self: "brock" });

    expect((await get("")).status).toBe(401);
    expect((await get("", "nope")).status).toBe(401);
    const legacy = await get("", LEGACY);
    expect(legacy.status).toBe(403);
    expect(await legacy.json()).toEqual({ ok: false, error: "team token required" });
    expect((await get("?group=Bad_Group", SECRETS.nate)).status).toBe(400);
    const missing = await get("?group=no-such-group", SECRETS.nate);
    expect(missing.status).toBe(404);
    expect(await missing.json()).toEqual({ ok: false, error: "group not found" });

    await post(SECRETS.nate, snap(LEAD, 0));
    expect((await get(`?group=${LEAD}&after=garbage`, SECRETS.nate)).status).toBe(400);
  });

  it("drops malformed token entries without logging their values", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.stubEnv("T3_SWARM_TEAM_TOKENS", JSON.stringify({ good: "nate", "hush-1": "Not A Handle", "hush-2": "waytoolonghandle", "": "maya" }));
    expect(swarmTeamTokens()).toEqual([["good", "nate"]]);
    vi.stubEnv("T3_SWARM_TEAM_TOKENS", "{hush-3");
    expect(swarmTeamTokens()).toEqual([]);
    expect(JSON.stringify(warn.mock.calls)).not.toContain("hush");
  });
});

describe("write isolation", () => {
  it("lets each token write its own pod only", async () => {
    await pair();
    await expect(as("brock", msg(LEAD, 1))).rejects.toEqual(refused(403));
    await expect(as("nate", msg(`${LEAD}-brock`, 1))).rejects.toEqual(refused(403));
    await expect(as("maya", msg(`${LEAD}-brock`, 1))).rejects.toEqual(refused(403));
    await expect(as(undefined, msg(LEAD, 1))).rejects.toEqual(refused(403));
    await expect(as("nate", msg("Bad", 1, {}, { group: "Bad" }))).rejects.toEqual(refused(400));
    expect(await as("brock", msg(`${LEAD}-brock`, 1))).toMatchObject([{ status: "appended" }]);
  });

  it("compares whole IDs when the lead ID itself ends in a teammate's handle", async () => {
    const group = "fix-brock";
    await as("nate", snap(group, 0, {}, { group }));
    // `fix-brock` ends with "-brock", but it is Nate's Lead pod.
    await expect(as("brock", msg(group, 1, {}, { group }))).rejects.toEqual(refused(403));
    await expect(as("brock", snap("fix-brock", 0, { swarmCharter: charter("fix") }, { group: "fix" }))).rejects.toEqual(refused(404));
    expect(await as("brock", snap("fix-brock-brock", 0, {}, { group }))).toMatchObject([{ status: "created" }]);

    // Nor can Brock reach that root as a Guest of a group called `fix`.
    await as("maya", snap("fix", 0, {}, { group: "fix" }));
    await expect(as("brock", snap("fix-brock", 1, {}, { group: "fix" }))).rejects.toEqual(refused(403));
    // The reverse: a Guest's pod ID can't later be chartered as a group of its own.
    await as("amy", snap("fix-amy", 0, {}, { group: "fix" }));
    await expect(as("nate", snap("fix-amy", 0, {}, { group: "fix-amy", id: "late" }))).rejects.toEqual(refused(403));
    expect(await readSwarmFeed(team, { group: "fix-amy", self: "nate", limit: 1 })).toBeNull();

    const feed = await feedOf(group);
    expect(feed.pods.map((p) => [p.podId, p.handle, p.role])).toEqual([
      ["fix-brock", "nate", "lead"],
      ["fix-brock-brock", "brock", "guest"],
    ]);
  });

  it("refuses a pod ID and run ID that name different pods", async () => {
    await pair();
    const forged = msg(`${LEAD}-brock`, 1, { workflowRunId: `swarm-pilot:${LEAD}` });
    await expect(as("brock", forged)).rejects.toEqual(refused(403));
  });

  it("refuses ungrouped writes to a grouped pod, so nobody can end the Lead from outside", async () => {
    await pair();
    const end = snap(LEAD, 9, { pilotPhase: "cancelled" }, { group: null, type: "workflow.run_ended" });
    await expect(as(undefined, end)).rejects.toEqual(refused(403));
    await expect(as("brock", end)).rejects.toEqual(refused(403));
    expect((await feedOf()).leadTerminal).toBe(false);
  });

  it("needs a charter first, and only from the Lead's run_started", async () => {
    await expect(as("brock", snap(`${LEAD}-brock`, 0))).rejects.toEqual(refused(404));
    await expect(as("nate", msg(LEAD, 1))).rejects.toEqual(refused(403));
    await expect(as("nate", snap(LEAD, 1, { swarmCharter: charter(LEAD) }))).rejects.toEqual(refused(403));
    await expect(as("nate", snap(LEAD, 0, { swarmCharter: undefined }))).rejects.toEqual(refused(403));
    await expect(as("nate", snap(LEAD, 0, { swarmCharter: charter(LEAD, { start: "main" }) }))).rejects.toThrow("swarmCharter is invalid: start");
    await expect(as("nate", snap(LEAD, 0, { swarmCharter: charter("other") }))).rejects.toThrow("swarmCharter is invalid: id");
    await expect(as("nate", snap(LEAD, 0, { swarmCharter: charter(LEAD, { goal: "x".repeat(10_000) }) }))).rejects.toEqual(refused(413));
    expect((await listEpics(team, { status: "all" })).epics).toEqual([]);
  });
});

describe("charter", () => {
  it("is written once, stamped by the server, without host-local fields", async () => {
    await as("nate", snap(LEAD, 0, { swarmCharter: charter(LEAD, { allowHarnessEdits: true, leadHandle: "brock", channel: "elsewhere", projectId: "HOST_LOCAL", models: { x: "HOST_LOCAL" } }) }));
    const first = (await feedOf()).charter;
    expect(first).toEqual({ ...charter(LEAD), allowHarnessEdits: true, leadHandle: "nate", channel: "crab-dodger" });

    // A replay, or a second start with other terms, changes nothing; another lead is refused.
    await as("nate", snap(LEAD, 0));
    await as("nate", snap(LEAD, 0, { swarmCharter: charter(LEAD, { goal: "Something else" }) }, { id: "again" }));
    await expect(as("brock", snap(LEAD, 0, {}, { id: "takeover" }))).rejects.toEqual(refused(403));
    expect((await feedOf()).charter).toEqual(first);
  });

  it("keeps the feed thread out of the epic list and the charter off the pod's thread", async () => {
    await pair();
    const { epics } = await listEpics(team, { status: "all" });
    expect(epics.map((e) => e.title).sort()).toEqual([`Swarm · ${LEAD}`, `Swarm · ${LEAD}-brock`]);
    expect((await team.thread(epics.find((e) => e.title === `Swarm · ${LEAD}`)!.id)).message.text).not.toContain("npm run bench");
  });

  it("pins every pod to the Lead's channel over each host's own routing", async () => {
    vi.stubEnv("T3_BOARD_PROJECT_MAP", JSON.stringify({ "nate-proj": "game", "brock-proj": "brocks-stuff" }));
    await as("nate", snap(LEAD, 0, {}, { projectId: "nate-proj" }));
    await as("brock", snap(`${LEAD}-brock`, 0, {}, { projectId: "brock-proj" }));
    await as("nate", snap(LEAD, 1, {}, { projectId: "brock-proj" }));
    const { epics } = await listEpics(team, { status: "all" });
    expect(epics.map((e) => e.channel)).toEqual(["game", "game"]);
    expect((await feedOf()).pods).toHaveLength(2);
  });
});

describe("pod root labels", () => {
  it("stays within the Board's 16 labels with every optional field set", async () => {
    await as("nate", snap(LEAD, 0));
    await as("nate", msg(LEAD, 1, { kind: "checkpoint", score: 120 }));
    const full = snap(LEAD, 5, {
      pilotPhase: "complete",
      qaPassed: true,
      candidateSha: SHA,
      compareUrl: `https://github.com/acme/crab-dodger/compare/${START}...${SHA}`,
      objective: { slug: "steps", baseline: 100, direction: "higher", best: 150, unit: "steps/sec" },
      reason: "why",
    });
    await as("nate", full);
    const root = await getWriter(team).posted(idempotencyKey("wf", `swarm-pilot:${LEAD}`));
    // `chan` is only set on roots that predate their channel; count it too.
    const event = publicSwarmPilotEvent(parseRelayEvent({ ...full, data: { ...full.data, pilotRevision: 6 } }));
    const patch = rootPatch(root.labels, event, "epic", { rootChannel: "general", targetChannel: "crab-dodger" });
    const labels: Record<string, string> = { ...root.labels, ...patch.set };
    expect(Object.keys(labels)).toEqual(
      expect.arrayContaining(["kind", "run", "status", "workflow", "repo", "pid", "title", "updated", "sp", "step", "sha", "compare", "blocker", "chan", "sg"]),
    );
    expect(labels.sg).toBe(LEAD);
    expect(Object.keys(labels).length).toBeLessThanOrEqual(16);
    for (const value of Object.values(labels)) expect(value.length).toBeLessThanOrEqual(256);
  });

  it("leaves solo swarms unlabelled and drops a client's own ownerHandle", async () => {
    await as(undefined, snap("solo-1", 0, { ownerHandle: "nate" }, { group: null }));
    await as(undefined, msg("solo-1", 1, { kind: "checkpoint" }, { group: null }));
    const root = await getWriter(team).posted(idempotencyKey("wf", "swarm-pilot:solo-1"));
    expect(root.labels.sg).toBeUndefined();
    expect(root.labels.sp).toBe("0/competitive/deciding/1/99/1/6/1/0/;steps;100;higher;;");
    expect(JSON.stringify(await team.thread(root.id))).not.toContain("ownerHandle");
  });
});

describe("group feed fan-out", () => {
  it("bridges only high-signal messages to all, and Lead directives", async () => {
    await pair();
    const kinds = ["finding", "dead-end", "interface", "warning", "checkpoint", "question", "reply", "directive", "status"];
    for (const [i, kind] of kinds.entries()) {
      await as("nate", msg(LEAD, i + 1, { kind }));
      await as("brock", msg(`${LEAD}-brock`, i + 1, { kind }));
      await as("nate", msg(LEAD, i + 21, { kind, to: "w1" }));
    }
    await as("nate", snap(LEAD, 40));
    const { messages } = await feedOf();
    const seen = (handle: string) => messages.filter((m) => m.handle === handle).map((m) => m.kind);
    expect(seen("nate")).toEqual(["dead-end", "interface", "warning", "checkpoint", "directive"]);
    expect(seen("brock")).toEqual(["dead-end", "interface", "warning", "checkpoint"]);
    expect(messages.every((m) => m.to === "all")).toBe(true);

    // Only bridged messages reach the feed thread, and its root labels never move.
    const root = await getWriter(team).posted(idempotencyKey("grp", LEAD));
    expect((await team.thread(root.id)).replies).toHaveLength(messages.length);
    expect(root.labels).toEqual({ kind: "swarm-group", group: LEAD });
  });

  it("completes a bridge that failed after the pod's own reply landed, exactly once", async () => {
    await pair();
    let failures = 1;
    // Fails the first write to the feed thread, like a Board 5xx between the two replies.
    const flaky = (target: Board): Board =>
      new Proxy(target, {
        get(t, key) {
          if (key === "as") return (...args: Parameters<Board["as"]>) => flaky(t.as(...args));
          if (key === "reply") {
            return (id: string, input: { id?: string; text: string }) => {
              if (input.id?.startsWith("grp-") && failures-- > 0) return Promise.reject(new Error("board 503"));
              return t.reply(id, input);
            };
          }
          const value = Reflect.get(t, key, t);
          return typeof value === "function" ? value.bind(t) : value;
        },
      });
    const lost = msg(`${LEAD}-brock`, 2, { kind: "checkpoint", score: 130 });
    await as("brock", msg(`${LEAD}-brock`, 1, { kind: "checkpoint", score: 120 }));
    await expect(as("brock", lost, flaky(team))).rejects.toThrow("board 503");
    expect(await bridgedIds()).toEqual([`sp-${LEAD}-brock-msg-1`]);

    // Meanwhile a snapshot reports the same best, which alone would throttle the retry.
    await as("brock", snap(`${LEAD}-brock`, 3, { objective: { slug: "steps", baseline: 100, direction: "higher", best: 130 } }));
    expect(await as("brock", lost)).toMatchObject([{ status: "duplicate" }]);
    await as("brock", lost);
    expect(await bridgedIds()).toEqual([`sp-${LEAD}-brock-msg-1`, `sp-${LEAD}-brock-msg-2`]);
    const pod = await getWriter(team).posted(idempotencyKey("wf", `swarm-pilot:${LEAD}-brock`));
    expect((await team.thread(pod.id)).replies.filter((r) => r.text.includes('"swarm.board_message"'))).toHaveLength(2);
  });

  it("allows 3 KiB for the Lead's digest and 800 bytes for everything else", async () => {
    await pair();
    const digest = `[digest]\n${"é`\"line\"`\n".repeat(400)}`.slice(0, 2200);
    const bytes = (s: string) => new TextEncoder().encode(s).length;
    expect(bytes(digest)).toBeGreaterThan(2200);
    const over = `[digest] ${"é".repeat(3000)}`;
    await as("nate", msg(LEAD, 1, { kind: "directive", body: digest }));
    await as("nate", msg(LEAD, 2, { kind: "directive", body: over }));
    await as("nate", msg(LEAD, 3, { kind: "directive", body: over.slice(1) }));
    await as("nate", msg(LEAD, 4, { kind: "warning", body: over }));
    const [full, cut, plain, warning] = (await feedOf()).messages.map((m) => m.body);
    expect(full).toBe(digest.trim());
    expect(bytes(cut!)).toBeLessThanOrEqual(3072);
    expect(bytes(cut!)).toBeGreaterThan(3060);
    for (const body of [plain!, warning!]) {
      expect(bytes(body)).toBeLessThanOrEqual(800);
      expect(body.endsWith("…")).toBe(true);
    }
    // A Guest's `[digest]` is an ordinary, local directive.
    await as("brock", msg(`${LEAD}-brock`, 1, { kind: "directive", body: over }));
    expect((await feedOf()).messages).toHaveLength(4);
    const guest = (await listEpics(team, { status: "all" })).epics.find((e) => e.swarmHandle === "brock")!;
    expect(bytes((await getEpicDetail(team, guest.id))!.swarmMessages![0]!.body)).toBeLessThanOrEqual(800);
  });

  it("fits a full-size ASCII digest in one Board message", async () => {
    await as("nate", snap(LEAD, 0));
    const body = `[digest]\n${"- 162100 `src/a.ts` ok\n".repeat(140)}`.slice(0, 3071) + "z";
    expect(body).toHaveLength(3072);
    await as("nate", msg(LEAD, 1, { kind: "directive", body }));
    const [message] = (await feedOf()).messages;
    expect(message!.body).toBe(body);
    expect((await team.thread(message!.id)).replies[0]!.text.length).toBeLessThanOrEqual(MAX_MESSAGE_CHARS);
  });
});

describe("checkpoint throttle", () => {
  const guest = `${LEAD}-brock`;
  const checkpoint = (seq: number, at: number, fields: Record<string, unknown> = {}) =>
    as("brock", msg(guest, seq, { kind: "checkpoint", ...fields }, { at }));
  const seqs = async () => (await bridgedIds()).map((id) => Number(id.split("-").at(-1)));

  it("bridges the first, a better score, a forced one, and one per five minutes", async () => {
    await pair();
    await checkpoint(1, 10, { score: 120 }); // first
    await checkpoint(2, 11, { score: 119 }); // worse
    await checkpoint(3, 12, { score: 120 }); // equal
    await checkpoint(4, 13); // unscored
    await checkpoint(5, 14, { score: 121 }); // better
    await checkpoint(6, 15, { score: 90, forceBridge: true }); // forced
    await checkpoint(7, 19.99); // just under five minutes
    await checkpoint(8, 20); // five minutes
    await checkpoint(9, 21, { score: 121 }); // the forced low score didn't lower the bar
    await as("brock", msg(guest, 10, { kind: "warning" }, { at: 21 })); // never throttled
    expect(await seqs()).toEqual([1, 5, 6, 8, 10]);

    // Redelivering a throttled checkpoint doesn't slip it through.
    await checkpoint(2, 11, { score: 119 });
    expect(await seqs()).toEqual([1, 5, 6, 8, 10]);
  });

  it("survives snapshots, counts their best score, and honours a lower-is-better objective", async () => {
    await pair();
    const objective = { slug: "bytes", baseline: 200, direction: "lower" };
    await as("brock", snap(guest, 1, { objective }));
    await checkpoint(1, 10, { score: 180 });
    await as("brock", snap(guest, 2, { objective: { ...objective, best: 150 } }));
    await checkpoint(2, 11, { score: 160 }); // beats 180, not the snapshot's 150
    await checkpoint(3, 12, { score: 140 });
    expect(await seqs()).toEqual([1, 3]);
    const root = await getWriter(team).posted(idempotencyKey("wf", `swarm-pilot:${guest}`));
    expect(readSwarmPilot(root.labels)).toMatchObject({ boardMessages: 3, objective: { best: 150 } });
  });

  it("throttles a pod whose first snapshot hasn't landed, and each pod on its own", async () => {
    await as("nate", snap(LEAD, 0));
    await checkpoint(1, 10);
    await checkpoint(2, 11);
    await as("nate", msg(LEAD, 1, { kind: "checkpoint" }, { at: 11 }));
    await as("brock", snap(guest, 1));
    await checkpoint(3, 12);
    expect(await bridgedIds()).toEqual([`sp-${guest}-msg-1`, `sp-${LEAD}-msg-1`]);
  });

  it("adds no Board calls to a throttled checkpoint", async () => {
    await pair();
    const calls = async (event: unknown) => {
      const seen: string[] = [];
      await as("brock", event, counted(team, seen));
      return seen.sort();
    };
    await checkpoint(1, 10);
    const local = await calls(msg(guest, 2, { kind: "status" }, { at: 11 }));
    expect(await calls(msg(guest, 3, { kind: "checkpoint" }, { at: 12 }))).toEqual(local);
  });
});

describe("GET /api/swarm-feed shape", () => {
  it("answers two pods from their labels, with the Lead's phase", async () => {
    await pair();
    await as("nate", snap(LEAD, 1, { candidateSha: SHA, objective: { slug: "steps", baseline: 100, direction: "higher", best: 162100 } }));
    await as("brock", msg(`${LEAD}-brock`, 7, { kind: "checkpoint", body: "162,000 steps/sec" }));
    const at = (m: number) => new Date(T0 + m * 60_000).toISOString();
    const feed = await feedOf();
    expect(feed).toEqual({
      group: LEAD,
      self: "nate",
      charter: { ...charter(LEAD), leadHandle: "nate", channel: "crab-dodger" },
      leadPhase: "running",
      leadTerminal: false,
      pods: [
        { podId: LEAD, handle: "nate", role: "lead", phase: "running", bestScore: 162100, candidateSha: SHA, updated: at(1) },
        { podId: `${LEAD}-brock`, handle: "brock", role: "guest", phase: "deciding", updated: at(7) },
      ],
      messages: [
        {
          id: expect.any(String),
          eventId: `sp-${LEAD}-brock-msg-7`,
          podId: `${LEAD}-brock`,
          handle: "brock",
          from: "w1",
          to: "all",
          kind: "checkpoint",
          branch: `t3-swarm-pilot/${LEAD}-brock/w1`,
          sha: SHA,
          files: ["src/a.ts"],
          body: "162,000 steps/sec",
          at: at(7),
        },
      ],
      nextAfter: feed.messages[0]!.id,
    });
    expect(await feedOf(LEAD, { after: feed.nextAfter! })).toMatchObject({ messages: [], nextAfter: feed.nextAfter });
  });

  it.each([
    ["paused", false],
    ["blocked", false],
    ["deciding", false],
    ["final-qa", false],
    ["cleanup-pending", false],
    ["complete", true],
    ["no-improvement", true],
    ["qa-failed", true],
    ["incomplete", true],
    ["cancelled", true],
    ["stopped-with-progress", true],
  ])("leadPhase %s is terminal: %s", async (pilotPhase, terminal) => {
    await as("nate", snap(LEAD, 0));
    await as("nate", snap(LEAD, 1, { pilotPhase }));
    expect(await feedOf()).toMatchObject({ leadPhase: pilotPhase, leadTerminal: terminal, nextAfter: null });
  });

  it("pages ten pods' messages without gaps or repeats, in two reads after the charter", async () => {
    await as("nate", snap(LEAD, 0));
    const guests = ["amy", "bo", "cy", "di", "ed", "flo", "gus", "hal", "ivy"];
    for (const h of guests) await as(h, snap(`${LEAD}-${h}`, 0));
    const first = await feedOf();
    expect(first.pods.map((p) => p.handle)).toEqual(["nate", ...guests]);
    const reads: string[] = [];
    await readSwarmFeed(counted(team, reads), { group: LEAD, self: "nate", limit: 100 });
    expect(reads.sort()).toEqual(["posted", "thread", "threads"]);
    await as("nate", msg(LEAD, 1));
    const start = (await feedOf()).nextAfter!;
    const sent: string[] = [];
    for (let seq = 1; seq <= 3; seq++) {
      for (const h of guests) {
        await as(h, msg(`${LEAD}-${h}`, seq));
        sent.push(`sp-${LEAD}-${h}-msg-${seq}`);
      }
    }
    const got: string[] = [];
    let after = start;
    for (let page = await feedOf(LEAD, { after, limit: 10 }); page.messages.length; page = await feedOf(LEAD, { after, limit: 10 })) {
      expect(page.messages.length).toBeLessThanOrEqual(10);
      got.push(...page.messages.map((m) => m.eventId));
      after = page.nextAfter!;
    }
    expect(got).toEqual(sent);
    // With no cursor, a joining pod gets the newest messages.
    expect((await feedOf(LEAD, { limit: 5 })).messages.map((m) => m.eventId)).toEqual(sent.slice(-5));
  });
});

describe("Grouped Pod Strip", () => {
  it("shows every pod's handle, phase and best score on grouped cards, and nothing on solo ones", async () => {
    await pair();
    await as("nate", snap(LEAD, 1, { objective: { slug: "steps", baseline: 100, direction: "higher", best: 162100 } }));
    await as("brock", snap(`${LEAD}-brock`, 1, { pilotPhase: "final-qa", objective: undefined }));
    await as(undefined, snap("solo-1", 0, {}, { group: null }));
    const { epics } = await listEpics(team, { status: "all" });
    const card = (title: string) => {
      const epic = epics.find((e) => e.title === title)!;
      return renderToStaticMarkup(createElement(EpicCard, { epic, now: T0, onOpen: () => {}, pods: swarmPods(epic, epics) }));
    };
    const strip = /<ul aria-label="Pods in swarm group crab-opt-1".*?<\/ul>/.exec(card(`Swarm · ${LEAD}-brock`))![0];
    const pods = strip.split("</li>").slice(0, -1).map((li) => li.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim());
    expect(pods).toEqual(["nate Swarming 162,100", "brock Cold QA"]);
    expect(strip.split("</li>")[1]).toContain('aria-current="true"');
    expect(card("Swarm · solo-1")).not.toContain("Pods in swarm group");
  });
});
