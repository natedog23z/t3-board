"use client";

import { formatModel, relativeTime } from "@/lib/format";
import { missionBadge } from "@/lib/mission";
import { SWARM_PILOT_WORKFLOW, swarmPilotBadge } from "@/lib/swarm-pilot";
import type { EpicSummary } from "@/lib/queries";
import { CompareChip, PrChip, PreviewChip, ShaChip, WhereBadge } from "./Chips";
import { StatusBadge } from "./StatusBadge";
import { MissionProgress } from "./MissionProgress";
import { SwarmPilotProgress } from "./SwarmPilotProgress";
import { SwarmPodStrip } from "./SwarmPodStrip";
import { StepProgressBar } from "./StepProgressBar";

export function EpicCard({
  epic,
  now,
  onOpen,
  selected,
  pods = [],
}: {
  epic: EpicSummary;
  now: number;
  onOpen: (id: string) => void;
  selected?: boolean;
  /** Every pod of this card's swarm group, itself included. */
  pods?: readonly EpicSummary[];
}) {
  const merged = epic.status === "merged";
  const attention = epic.status === "paused";
  const modelLabel = formatModel(epic.model);
  const whereLabel = epic.where ?? (epic.machine ? (epic.machine === "mac-mini" ? "Mac mini" : epic.machine) : undefined);
  return (
    <article
      className={`group relative min-w-0 rounded-2xl border bg-ink-900/80 p-4 transition-colors ${
        selected ? "border-run/50 bg-ink-850" : "border-ink-700/80 hover:border-ink-600 hover:bg-ink-850"
      } ${attention ? "shadow-[inset_3px_0_0_var(--color-pause)]" : ""}`}
    >
      <button
        type="button"
        onClick={() => onOpen(epic.id)}
        className="absolute inset-0 z-0 rounded-2xl focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-run"
        aria-label={`Open ${epic.title}`}
      />

      <div className="pointer-events-none relative flex items-center gap-2">
        <StatusBadge
          label={(epic.sha && missionBadge(epic.mission, epic.status)) || swarmPilotBadge(epic.swarmPilot, epic.status)}
          status={epic.status}
          workflow={epic.workflow}
        />
        <span className="min-w-0 truncate rounded-md bg-ink-800 px-1.5 py-0.5 font-mono text-[11px] text-ink-300 ring-1 ring-inset ring-ink-700">
          {epic.channel}
        </span>
        <span className="ml-auto shrink-0 text-[11px] tabular-nums text-ink-400" title={epic.updatedAt}>
          {relativeTime(epic.updatedAt, now)}
        </span>
      </div>

      <h3 className="pointer-events-none relative mt-2.5 line-clamp-2 text-[15.5px] font-semibold leading-snug text-ink-100">{epic.title}</h3>

      <div className="pointer-events-none relative mt-1.5 flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-1 text-[12px] text-ink-400">
        {epic.step ? (
          <span className="truncate font-mono text-ink-200">{epic.step}</span>
        ) : (
          <span className="truncate">{epic.kind === "thread" ? "Thread" : (epic.workflow ?? "workflow")}</span>
        )}
        {modelLabel && (
          <>
            <span aria-hidden>·</span>
            <span className="truncate font-medium text-ink-200">{modelLabel}</span>
          </>
        )}
        {whereLabel && (
          <>
            <span aria-hidden>·</span>
            <WhereBadge where={whereLabel} kind={epic.whereKind} />
          </>
        )}
        {!modelLabel && !whereLabel && (
          <>
            <span aria-hidden>·</span>
            <span className="shrink-0">{epic.events} events</span>
          </>
        )}
      </div>

      {epic.goalProgress && (
        <p className="mt-2 text-[12px] tabular-nums text-ink-300">{epic.goalProgress}</p>
      )}
      {epic.kind === "epic" && (
        <div className="pointer-events-none relative mt-3.5">
          {epic.workflow === "run-mission" ? (
            <MissionProgress epic={epic} />
          ) : epic.workflow === SWARM_PILOT_WORKFLOW ? (
            <SwarmPilotProgress epic={epic} />
          ) : (
            <StepProgressBar progress={epic.progress} />
          )}
          <SwarmPodStrip epic={epic} pods={pods} onOpen={onOpen} />
        </div>
      )}

      {attention && epic.blocker && (
        <p className="pointer-events-none relative mt-3 rounded-lg bg-pause/8 px-2.5 py-2 text-[12.5px] leading-snug text-pause ring-1 ring-inset ring-pause/20">
          <span className="line-clamp-2">{epic.blocker}</span>
        </p>
      )}

      {(epic.pr || epic.preview || epic.compare || epic.sha) && (
        <div className="pointer-events-none relative mt-3 flex flex-wrap items-center gap-2">
          {epic.pr && <PrChip href={epic.pr} number={epic.prNumber} />}
          {epic.preview && <PreviewChip href={epic.preview} />}
          {epic.compare && <CompareChip href={epic.compare} />}
          {epic.sha && <ShaChip sha={epic.sha} merged={merged} />}
        </div>
      )}
    </article>
  );
}
