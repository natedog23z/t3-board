"use client";

import { useEffect, useRef, useState } from "react";
import { endedStatus } from "@/lib/steps";
import { clockTime, formatDuration, formatModel, relativeTime, shortSha } from "@/lib/format";
import { missionBadge } from "@/lib/mission";
import { SWARM_PILOT_WORKFLOW, swarmPilotBadge } from "@/lib/swarm-pilot";
import type { EpicDetail, EpicSummary, StepRecord, TimelineEntry } from "@/lib/queries";
import { CompareChip, PrChip, PreviewChip, ShaChip, WhereBadge } from "./Chips";
import { StatusBadge } from "./StatusBadge";
import { MissionProgress } from "./MissionProgress";
import { SwarmMessageBoard } from "./SwarmMessageBoard";
import { SwarmPilotProgress } from "./SwarmPilotProgress";
import { SwarmPodStrip } from "./SwarmPodStrip";
import { StepProgressBar } from "./StepProgressBar";

function entryTone(entry: TimelineEntry): string {
  if (entry.type === "workflow.run_ended") {
    if (entry.ok === false) return "bg-stop";
    const status = endedStatus(entry);
    return status === "merged" ? "bg-ship" : status === "completed" ? "bg-done" : "bg-stop";
  }
  if (entry.type === "workflow.needs_input" || entry.type === "workflow.run_paused" || entry.type === "relay.stall" || entry.type === "thread.needs_input") return "bg-pause";
  if (entry.ok === false) return "bg-stop";
  if (entry.ok === true) return "bg-ship";
  return "bg-run";
}

function Meta({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="min-w-0">
      <dt className="text-[10px] font-semibold uppercase tracking-[0.1em] text-ink-500">{label}</dt>
      <dd className="mt-0.5 truncate font-mono text-[12px] text-ink-200">{children}</dd>
    </div>
  );
}

function stepDot(status: string): string {
  const s = status.toLowerCase();
  if (s === "running" || s === "waiting" || s === "working" || s === "starting") return "bg-run animate-pulse-soft";
  if (s === "completed" || s === "complete" || s === "passed" || s === "succeeded") return "bg-ship";
  if (s === "paused") return "bg-pause";
  if (s === "failed" || s === "error" || s === "stopped" || s === "cancelled" || s === "canceled") return "bg-stop";
  return "bg-ink-500";
}

function StepsList({ steps, now }: { steps: StepRecord[]; now: number }) {
  return (
    <ol className="divide-y divide-ink-800/80 rounded-xl border border-ink-800 bg-ink-950/40">
      {steps.map((s, idx) => {
        const isActive = ["running", "waiting", "working", "starting"].includes(s.status.toLowerCase());
        const modelLabel = formatModel(s.model);
        const dur = formatDuration(s.startedAt, s.endedAt, now);
        return (
          <li key={`${s.name}-${idx}`} className="flex items-center gap-2.5 px-3 py-2.5">
            <span className={`h-2 w-2 shrink-0 rounded-full ${stepDot(s.status)}`} aria-hidden />
            <div className="min-w-0 flex-1">
              <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                <span className={`font-mono text-[12px] font-medium ${isActive ? "text-run" : "text-ink-100"}`}>{s.name}</span>
                {modelLabel && <span className="truncate text-[12px] text-ink-300">{modelLabel}</span>}
                {s.where && <WhereBadge where={s.where} kind={s.whereKind} sandboxId={s.sandboxId} />}
              </div>
            </div>
            <span className="shrink-0 font-mono text-[11px] tabular-nums text-ink-400">
              {dur || (isActive ? "running" : s.status)}
            </span>
          </li>
        );
      })}
    </ol>
  );
}

function Timeline({ entries, now }: { entries: TimelineEntry[]; now: number }) {
  return (
    <ol className="relative mt-1 space-y-0">
      {entries.map((entry, i) => {
        const modelLabel = formatModel(entry.model);
        return (
          <li key={entry.id} className="relative flex gap-3 pb-5">
            {i < entries.length - 1 && <span className="absolute left-[5px] top-4 bottom-0 w-px bg-ink-700" aria-hidden />}
            <span className={`relative mt-1.5 h-[11px] w-[11px] shrink-0 rounded-full ring-4 ring-ink-900 ${entryTone(entry)}`} aria-hidden />
            <div className="min-w-0 flex-1">
              <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                <span className="text-[13.5px] font-semibold text-ink-100">{entry.title}</span>
                {entry.step && <span className="rounded bg-ink-800 px-1.5 py-px font-mono text-[11px] text-ink-200 ring-1 ring-inset ring-ink-700">{entry.step}</span>}
                {modelLabel && <span className="text-[11.5px] text-ink-300">{modelLabel}</span>}
                {entry.where && <WhereBadge where={entry.where} kind={entry.whereKind} sandboxId={entry.sandboxId} />}
                {entry.outcome && (
                  <span className={`text-[11.5px] font-medium ${entry.ok === false ? "text-stop" : entry.ok === true ? "text-ship" : "text-ink-300"}`}>{entry.outcome}</span>
                )}
                <time className="ml-auto text-[11px] tabular-nums text-ink-500" dateTime={entry.at} title={clockTime(entry.at)}>
                  {relativeTime(entry.at, now)}
                </time>
              </div>
              {entry.summary && <p className="mt-1 whitespace-pre-wrap break-words text-[13px] leading-relaxed text-ink-300">{entry.summary}</p>}
              {entry.reason && (
                <p className="mt-1.5 whitespace-pre-wrap break-words border-l-2 border-pause/60 pl-2.5 text-[12.5px] leading-relaxed text-pause/90">{entry.reason}</p>
              )}
              {(entry.pr || entry.preview || entry.mergeSha || entry.sha) && (
                <div className="mt-2 flex flex-wrap gap-1.5">
                  {entry.pr && <PrChip href={entry.pr} number={entry.prNumber} />}
                  {entry.preview && <PreviewChip href={entry.preview} />}
                  {entry.mergeSha ? <ShaChip sha={entry.mergeSha} merged /> : entry.sha ? <ShaChip sha={entry.sha} /> : null}
                </div>
              )}
            </div>
          </li>
        );
      })}
    </ol>
  );
}

export function EpicDetailSheet({
  id,
  summary,
  refreshKey,
  now,
  onClose,
  pods = [],
  onOpen,
}: {
  id: string;
  summary?: EpicSummary;
  refreshKey: number;
  now: number;
  onClose: () => void;
  /** Every pod of this epic's swarm group, itself included. */
  pods?: readonly EpicSummary[];
  onOpen: (id: string) => void;
}) {
  const [detail, setDetail] = useState<EpicDetail | null>(null);
  const [error, setError] = useState<string | null>(null);
  const closeRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    setDetail(null);
    setError(null);
  }, [id]);

  useEffect(() => {
    const controller = new AbortController();
    fetch(`/api/epics/${encodeURIComponent(id)}`, { cache: "no-store", signal: controller.signal })
      .then(async (res) => {
        if (res.status === 401) {
          window.location.href = `/login?next=${encodeURIComponent(window.location.pathname + window.location.search)}`;
          return;
        }
        const body = (await res.json()) as { ok: boolean; epic?: EpicDetail; error?: string };
        if (!res.ok || !body.epic) throw new Error(body.error ?? `HTTP ${res.status}`);
        setDetail(body.epic);
        setError(null);
      })
      .catch((err: Error) => {
        if (err.name !== "AbortError") setError(err.message);
      });
    return () => controller.abort();
  }, [id, refreshKey]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    window.addEventListener("keydown", onKey);
    const overflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    closeRef.current?.focus({ preventScroll: true });
    return () => {
      window.removeEventListener("keydown", onKey);
      document.body.style.overflow = overflow;
    };
  }, [onClose]);

  const epic =
    summary?.mission && summary.mission.revision > (detail?.mission?.revision ?? -1)
      ? summary
      : summary?.swarmPilot && summary.swarmPilot.revision > (detail?.swarmPilot?.revision ?? -1)
        ? summary
        : detail ?? summary;
  const compare = detail?.compare ?? epic?.compare;
  const isSwarmPilot = epic?.workflow === SWARM_PILOT_WORKFLOW;

  return (
    <div className="fixed inset-0 z-50" role="dialog" aria-modal="true" aria-label={epic?.title ?? "Epic details"}>
      <button type="button" className="absolute inset-0 animate-fade-in bg-ink-950/70 backdrop-blur-[2px]" aria-label="Close details" onClick={onClose} tabIndex={-1} />
      <section
        className={`absolute inset-x-0 bottom-0 flex max-h-[90dvh] animate-sheet-up flex-col overflow-hidden rounded-t-3xl border-t border-ink-700 bg-ink-900 shadow-2xl md:inset-y-0 md:left-auto md:right-0 md:max-h-none md:animate-drawer-in md:rounded-none md:rounded-l-2xl md:border-l md:border-t-0 ${
          isSwarmPilot ? "md:w-[560px]" : "md:w-[480px]"
        }`}
      >
        <div className="flex justify-center pt-2.5 md:hidden" aria-hidden>
          <span className="h-1 w-10 rounded-full bg-ink-600" />
        </div>
        <header className="flex items-start gap-3 border-b border-ink-800 px-5 pb-4 pt-3 md:pt-[max(1.25rem,env(safe-area-inset-top))]">
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-2">
              {epic && (
                <StatusBadge
                  label={(epic.sha && missionBadge(epic.mission, epic.status)) || swarmPilotBadge(epic.swarmPilot, epic.status)}
                  status={epic.status}
                  size="md"
                  workflow={epic.workflow}
                />
              )}
              {epic && <span className="rounded-md bg-ink-800 px-1.5 py-0.5 font-mono text-[11px] text-ink-300 ring-1 ring-inset ring-ink-700">{epic.channel}</span>}
            </div>
            <h2 className="mt-2 text-[18px] font-semibold leading-snug text-ink-100">{epic?.title ?? "Loading…"}</h2>
          </div>
          <button
            ref={closeRef}
            type="button"
            onClick={onClose}
            className="-mr-2 -mt-1 grid h-11 w-11 shrink-0 place-items-center rounded-full text-ink-300 hover:bg-ink-800 hover:text-ink-100 focus-visible:outline-2 focus-visible:outline-run"
            aria-label="Close"
          >
            <svg viewBox="0 0 24 24" className="h-5 w-5" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden>
              <path d="M6 6l12 12M18 6L6 18" />
            </svg>
          </button>
        </header>

        <div className="flex-1 overflow-y-auto overscroll-contain px-5 pb-[max(1.5rem,env(safe-area-inset-bottom))] pt-4">
          {epic && epic.kind === "epic" && (
            <div className="rounded-xl border border-ink-800 bg-ink-950/50 p-3.5">
              {epic.workflow === "run-mission" ? (
                <MissionProgress epic={epic} detail />
              ) : epic.workflow === SWARM_PILOT_WORKFLOW ? (
                <SwarmPilotProgress
                  epic={epic}
                  detail
                  workers={detail?.swarmWorkers}
                  reviews={detail?.swarmReviews}
                />
              ) : (
                <StepProgressBar progress={epic.progress} size="lg" />
              )}
              <SwarmPodStrip epic={epic} pods={pods} onOpen={onOpen} />
            </div>
          )}

          {epic?.status === "paused" && epic.blocker && (
            <div className="mt-3 rounded-xl bg-pause/8 p-3 ring-1 ring-inset ring-pause/25">
              <div className="text-[10px] font-semibold uppercase tracking-[0.1em] text-pause">{epic.workflow === "run-mission" ? "Paused" : "Blocked"}</div>
              <p className="mt-1 whitespace-pre-wrap break-words text-[13.5px] leading-relaxed text-pause">{epic.blocker}</p>
            </div>
          )}
          {(epic?.status === "stopped" || epic?.status === "cancelled") && epic.blocker && (
            <div className="mt-3 rounded-xl bg-stop/8 p-3 text-[13.5px] text-stop ring-1 ring-inset ring-stop/25">{epic.blocker}</div>
          )}
          {epic?.status === "completed" && epic.blocker && (
            <div className="mt-3 rounded-xl bg-done/8 p-3 text-[13.5px] text-done ring-1 ring-inset ring-done/25">{epic.blocker}</div>
          )}

          {epic && (epic.pr || epic.preview || epic.sha || compare) && (
            <div className="mt-3 flex flex-wrap gap-2">
              {epic.pr && <PrChip href={epic.pr} number={epic.prNumber} />}
              {epic.preview && <PreviewChip href={epic.preview} />}
              {compare && <CompareChip href={compare} />}
              {epic.sha && <ShaChip sha={epic.sha} merged={epic.status === "merged"} />}
            </div>
          )}

          {epic && (
            <dl className="mt-4 grid grid-cols-2 gap-x-4 gap-y-3 rounded-xl border border-ink-800 p-3.5">
              {epic.kind === "epic" ? <Meta label="Workflow">{epic.workflow ?? "—"}</Meta> : <Meta label="Kind">thread</Meta>}
              <Meta label="Current step">{epic.step ?? "—"}</Meta>
              <Meta label="Model">{formatModel(epic.model) || "—"}</Meta>
              <Meta label="Where">
                {epic.where ? (
                  <span className="inline-flex items-center gap-1.5">
                    <WhereBadge where={epic.where} kind={epic.whereKind} sandboxId={detail?.sandboxId} />
                  </span>
                ) : (
                  epic.machine ?? "—"
                )}
              </Meta>
              <Meta label="Started">{clockTime(epic.startedAt)}</Meta>
              <Meta label="Updated">{relativeTime(epic.updatedAt, now)}</Meta>
              <Meta label={epic.kind === "epic" ? "Run" : "Thread"}>{epic.runId ?? epic.threadId ?? "—"}</Meta>
              {epic.sha ? (
                <Meta
                  label={
                    (epic.mission && !epic.mission.native) || (detail?.publishedSha && detail.publishedSha === epic.sha)
                      ? "Published SHA"
                      : epic.status === "merged"
                        ? "Merge SHA"
                        : epic.mission
                          ? "Candidate SHA"
                          : "Head SHA"
                  }
                >
                  {shortSha(epic.sha, 12)}
                </Meta>
              ) : (
                <Meta label="Events">{epic.events}</Meta>
              )}
            </dl>
          )}

          {detail?.steps && detail.steps.length > 0 && (
            <>
              <h3 className="mb-2.5 mt-5 text-[11px] font-semibold uppercase tracking-[0.12em] text-ink-400">Steps</h3>
              <StepsList steps={detail.steps} now={now} />
              {detail.stepsPruned ? (
                <p className="mt-1.5 text-[11.5px] text-ink-500">
                  {detail.stepsPruned} older step{detail.stepsPruned === 1 ? "" : "s"} not shown (trimmed to fit the board).
                </p>
              ) : null}
            </>
          )}

          {isSwarmPilot && (
            <>
              <h3 className="mb-3 mt-6 text-[11px] font-semibold uppercase tracking-[0.12em] text-ink-400">
                Swarm Message Board {detail?.swarmMessages ? `(${detail.swarmMessages.length})` : ""}
              </h3>
              {error && <p className="rounded-lg bg-stop/10 p-3 text-[13px] text-stop">Couldn’t load the board: {error}</p>}
              {!detail && !error && (
                <div className="space-y-3" aria-busy="true">
                  {[0, 1, 2].map((i) => (
                    <div key={i} className="h-16 animate-pulse rounded-lg bg-ink-800/60" />
                  ))}
                </div>
              )}
              {detail && (
                <SwarmMessageBoard
                  messages={detail.swarmMessages ?? []}
                  repo={detail.swarmPilot?.repo}
                  now={now}
                />
              )}
            </>
          )}

          <h3 className="mb-3 mt-6 text-[11px] font-semibold uppercase tracking-[0.12em] text-ink-400">Timeline</h3>
          {error && <p className="rounded-lg bg-stop/10 p-3 text-[13px] text-stop">Couldn’t load the timeline: {error}</p>}
          {!detail && !error && (
            <div className="space-y-3" aria-busy="true">
              {[0, 1, 2].map((i) => (
                <div key={i} className="h-12 animate-pulse rounded-lg bg-ink-800/60" />
              ))}
            </div>
          )}
          {detail && detail.timeline.length === 0 && <p className="text-[13px] text-ink-400">No events yet.</p>}
          {detail && detail.timeline.length > 0 && <Timeline entries={detail.timeline} now={now} />}
          {detail && (
            <a
              href={`/inspect?thread=${encodeURIComponent(detail.id)}`}
              className="mt-2 inline-flex min-h-11 items-center gap-1.5 text-[12.5px] font-medium text-ink-400 hover:text-ink-200"
            >
              Open raw thread in inspector →
            </a>
          )}
        </div>
      </section>
    </div>
  );
}
