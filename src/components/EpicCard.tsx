"use client";

import { relativeTime } from "@/lib/format";
import type { EpicSummary } from "@/lib/queries";
import { PrChip, PreviewChip, ShaChip } from "./Chips";
import { StatusBadge } from "./StatusBadge";
import { StepProgressBar } from "./StepProgressBar";

export function EpicCard({ epic, now, onOpen, selected }: { epic: EpicSummary; now: number; onOpen: (id: string) => void; selected?: boolean }) {
  const merged = epic.status === "merged";
  return (
    <article
      className={`group relative min-w-0 rounded-2xl border bg-ink-900/80 p-4 transition-colors ${
        selected ? "border-run/50 bg-ink-850" : "border-ink-700/80 hover:border-ink-600 hover:bg-ink-850"
      } ${epic.status === "paused" ? "shadow-[inset_3px_0_0_var(--color-pause)]" : ""}`}
    >
      <button
        type="button"
        onClick={() => onOpen(epic.id)}
        className="absolute inset-0 z-0 rounded-2xl focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-run"
        aria-label={`Open ${epic.title}`}
      />

      <div className="pointer-events-none relative flex items-center gap-2">
        <StatusBadge status={epic.status} />
        <span className="min-w-0 truncate rounded-md bg-ink-800 px-1.5 py-0.5 font-mono text-[11px] text-ink-300 ring-1 ring-inset ring-ink-700">
          {epic.channel}
        </span>
        <span className="ml-auto shrink-0 text-[11px] tabular-nums text-ink-400" title={epic.updatedAt}>
          {relativeTime(epic.updatedAt, now)}
        </span>
      </div>

      <h3 className="pointer-events-none relative mt-2.5 line-clamp-2 text-[15.5px] font-semibold leading-snug text-ink-100">{epic.title}</h3>

      <p className="pointer-events-none relative mt-1 flex min-w-0 items-center gap-1.5 truncate text-[12px] text-ink-400">
        {epic.kind === "thread" ? <span>Thread</span> : <span className="truncate">{epic.workflow ?? "workflow"}</span>}
        {epic.step && (
          <>
            <span aria-hidden>·</span>
            <span className="truncate font-mono text-ink-300">{epic.step}</span>
          </>
        )}
        <span aria-hidden>·</span>
        <span className="shrink-0">{epic.events} events</span>
      </p>

      {epic.kind === "epic" && (
        <div className="pointer-events-none relative mt-3.5">
          <StepProgressBar progress={epic.progress} />
        </div>
      )}

      {epic.status === "paused" && epic.blocker && (
        <p className="pointer-events-none relative mt-3 rounded-lg bg-pause/8 px-2.5 py-2 text-[12.5px] leading-snug text-pause ring-1 ring-inset ring-pause/20">
          <span className="line-clamp-2">{epic.blocker}</span>
        </p>
      )}

      {(epic.pr || epic.preview || epic.sha) && (
        <div className="pointer-events-none relative mt-3 flex flex-wrap items-center gap-2">
          {epic.pr && <PrChip href={epic.pr} number={epic.prNumber} />}
          {epic.preview && <PreviewChip href={epic.preview} />}
          {epic.sha && <ShaChip sha={epic.sha} merged={merged} />}
        </div>
      )}
    </article>
  );
}
