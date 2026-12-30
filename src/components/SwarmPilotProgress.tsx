"use client";

import { formatModel, shortSha } from "@/lib/format";
import { formatObjectiveDelta, type SwarmWorker } from "@/lib/swarm-pilot";
import type { EpicDetail, EpicSummary } from "@/lib/queries";
import { isTerminal } from "@/lib/steps";

function workerDot(state: string): string {
  const s = state.toLowerCase();
  if (s === "working" || s === "dispatching" || s === "allocating" || s === "integrating") return "bg-run animate-pulse-soft";
  if (s === "integrated") return "bg-ship";
  if (s === "returned") return "bg-done";
  if (s === "superseded" || s === "closed") return "bg-ink-400";
  if (s === "failed") return "bg-stop";
  return "bg-ink-500";
}

function WorkerRow({ worker, unit, repo }: { worker: SwarmWorker; unit?: string; repo?: string }) {
  const model = formatModel(worker.model);
  return (
    <li className="flex items-center gap-2 rounded-lg border border-ink-800/90 bg-ink-900/70 px-2.5 py-2 text-[12px]">
      <span className={`h-2 w-2 shrink-0 rounded-full ${workerDot(worker.state)}`} aria-hidden />
      <span className="font-mono font-semibold text-ink-100">{worker.id}</span>
      <span className="truncate text-ink-300">{model || worker.role}</span>
      <span className="rounded bg-ink-800 px-1.5 py-px font-mono text-[10.5px] text-ink-300">{worker.state}</span>
      {worker.score !== undefined && (
        <span className="ml-auto shrink-0 font-mono text-[11.5px] font-medium tabular-nums text-ship">
          {worker.score.toLocaleString("en-US")}
          {unit ? ` ${unit}` : ""}
        </span>
      )}
      {worker.sha && repo && (
        <a
          href={`https://github.com/${repo}/commit/${worker.sha}`}
          target="_blank"
          rel="noopener noreferrer"
          className="shrink-0 rounded bg-ink-800 px-1.5 py-px font-mono text-[10.5px] text-ink-300 hover:bg-ink-700 hover:text-ink-100"
        >
          {shortSha(worker.sha, 7)}
        </a>
      )}
    </li>
  );
}

export function SwarmPilotProgress({
  epic,
  detail = false,
  workers,
  reviews,
}: {
  epic: EpicSummary | EpicDetail;
  detail?: boolean;
  workers?: SwarmWorker[];
  reviews?: Record<string, string>;
}) {
  const sp = epic.swarmPilot;
  if (!sp) return <p className="text-xs text-ink-400">Waiting for Pilot SWARM progress…</p>;
  const totalMin = Math.max(1, sp.vmUsed + sp.vmLeft);
  const pct = Math.min(100, Math.round((sp.vmUsed / totalMin) * 100));
  const delta = sp.objective ? formatObjectiveDelta(sp.objective) : undefined;
  const qaText =
    sp.qaRounds > 0
      ? `QA round ${sp.qaRounds}/2${sp.qaPassed === true ? " · PASS" : sp.qaPassed === false ? " · FAIL" : ""}`
      : undefined;

  return (
    <section aria-label="Pilot SWARM progress" className="text-xs tabular-nums text-ink-300">
      <div className="flex flex-wrap items-center justify-between gap-1.5">
        <div className="flex items-center gap-1.5">
          <span className="rounded bg-ink-800 px-1.5 py-0.5 font-mono text-[10.5px] uppercase tracking-wider text-ink-200 ring-1 ring-inset ring-ink-700">
            {sp.topology}
          </span>
          <span className="font-medium text-ink-100">
            {sp.boardMessages} board msg{sp.boardMessages === 1 ? "" : "s"}
          </span>
        </div>
        <span>
          {sp.vmCreates}/{sp.vmMaxCreates} VMs · {sp.vmUsed}/{totalMin} min
        </span>
      </div>

      {sp.objective && (
        <div className="mt-2 flex flex-wrap items-baseline justify-between gap-1.5 rounded-lg bg-ink-950/70 px-2.5 py-1.5 ring-1 ring-inset ring-ink-800">
          <span className="font-mono text-[11px] text-ink-400">{sp.objective.slug}</span>
          <div className="flex items-baseline gap-1.5 font-mono text-[12px]">
            <span className="text-ink-400">{sp.objective.baseline.toLocaleString("en-US")}</span>
            {sp.objective.best !== undefined && (
              <>
                <span aria-hidden className="text-ink-500">
                  →
                </span>
                <span className="font-semibold text-ship">
                  {sp.objective.best.toLocaleString("en-US")}
                  {sp.objective.unit ? ` ${sp.objective.unit}` : ""}
                </span>
                {delta && <span className="rounded bg-ship/15 px-1.5 py-px text-[11px] font-semibold text-ship">{delta}</span>}
              </>
            )}
          </div>
        </div>
      )}

      <div className="mt-2.5 h-1.5 w-full overflow-hidden rounded-full bg-ink-800" aria-hidden>
        <div className="h-full rounded-full bg-run transition-all" style={{ width: `${pct}%` }} />
      </div>

      <div className="mt-2 flex flex-wrap items-center justify-between gap-2 text-[11.5px] text-ink-400">
        <span>{qaText ?? `${sp.vmLeft} VM-min left`}</span>
        {detail && reviews && (
          <div className="flex flex-wrap gap-1.5">
            {Object.entries(reviews).map(([role, verdict]) => (
              <span
                key={role}
                className={`rounded px-1.5 py-px font-mono text-[10.5px] font-semibold uppercase ${
                  verdict === "pass"
                    ? "bg-ship/15 text-ship"
                    : verdict === "fail"
                      ? "bg-stop/15 text-stop"
                      : "bg-ink-800 text-ink-300"
                }`}
              >
                {role}: {verdict}
              </span>
            ))}
          </div>
        )}
      </div>

      {detail && workers && workers.length > 0 && (
        <ul className="mt-3 space-y-1.5" aria-label="Swarm workers">
          {workers.map((w) => (
            <WorkerRow key={w.id} worker={w} unit={sp.objective?.unit} repo={sp.repo} />
          ))}
        </ul>
      )}

      {detail && !isTerminal(epic.status) && (
        <p className="mt-2.5 text-[11.5px] text-ink-400">Read-only view · Pause, steer or stop in the T3 parent thread.</p>
      )}
    </section>
  );
}
