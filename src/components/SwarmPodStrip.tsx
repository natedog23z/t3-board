"use client";

import type { EpicSummary } from "@/lib/queries";
import type { EpicStatus } from "@/lib/steps";
import { swarmPhaseLabel } from "@/lib/swarm-pilot";

const PHASE_TONE: Record<EpicStatus, string> = {
  running: "text-run",
  paused: "text-pause",
  merged: "text-ship",
  completed: "text-ship",
  stopped: "text-stop",
  cancelled: "text-ink-300",
};

/** Every pod of `epic`'s swarm group, the Lead first; empty for a solo Pilot SWARM. */
export function swarmPods(epic: EpicSummary, epics: readonly EpicSummary[]): EpicSummary[] {
  const group = epic.swarmGroup;
  if (!group) return [];
  const pods = epics.filter((e) => e.swarmGroup === group);
  if (!pods.some((e) => e.id === epic.id)) pods.push(epic);
  const isLead = (e: EpicSummary) => e.swarmPilot?.id === group;
  return pods.sort((a, b) => Number(isLead(b)) - Number(isLead(a)) || (a.swarmHandle ?? "").localeCompare(b.swarmHandle ?? ""));
}

/** Who else is in this multiplayer swarm: each pod's phase and best score, opening that pod's card. */
export function SwarmPodStrip({ epic, pods, onOpen }: { epic: EpicSummary; pods: readonly EpicSummary[]; onOpen: (id: string) => void }) {
  if (!epic.swarmGroup || pods.length === 0) return null;
  return (
    <ul aria-label={`Pods in swarm group ${epic.swarmGroup}`} className="mt-3 flex flex-wrap gap-1.5">
      {pods.map((pod) => {
        const current = pod.id === epic.id;
        const sp = pod.swarmPilot;
        const best = sp?.objective?.best;
        return (
          <li key={pod.id} className="min-w-0">
            <button
              type="button"
              onClick={() => onOpen(pod.id)}
              aria-current={current ? "true" : undefined}
              title={sp ? `${sp.id}${sp.id === epic.swarmGroup ? " (lead)" : ""}` : pod.title}
              className={`pointer-events-auto relative z-10 inline-flex min-h-11 max-w-full items-center gap-1.5 rounded-lg px-2.5 text-[11.5px] ring-1 ring-inset transition-colors hover:bg-ink-700 focus-visible:outline-2 focus-visible:outline-run ${
                current ? "bg-ink-800 ring-ink-500" : "bg-ink-900 ring-ink-700"
              }`}
            >
              <span className="truncate font-mono font-semibold text-ink-100">{pod.swarmHandle}</span>
              <span className={`shrink-0 font-medium ${PHASE_TONE[pod.status]}`}>{sp ? swarmPhaseLabel(sp.phase) : "Joining"}</span>
              {best !== undefined && <span className="shrink-0 font-mono tabular-nums text-ink-200">{best.toLocaleString("en-US")}</span>}
            </button>
          </li>
        );
      })}
    </ul>
  );
}
