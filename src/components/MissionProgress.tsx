import { qaProgress, type Mission } from "@/lib/mission";
import type { EpicSummary } from "@/lib/queries";
import { isTerminal } from "@/lib/steps";

const roles: Record<string, string> = {
  plan: "Planning · Neon",
  code: "Coding · Opus",
  hill: "Hill climb · Astra Persistent",
  review: "Code review · Neon",
  "browser-qa": "Browser QA · Codex",
  qa: "Review · QA",
  publish: "Publishing",
  idle: "Coordinator · Astra Persistent",
};

const landings: Record<NonNullable<Mission["publishMode"]>, string> = {
  candidate: "Candidate only",
  trunk: "Straight to trunk",
  "pr-safe": "PR, owner merges",
  "pr-auto": "PR, auto-merge",
};

export function MissionProgress({ epic, detail = false }: { epic: EpicSummary; detail?: boolean }) {
  const m = epic.mission;
  if (!m) return <p className="text-xs text-ink-400">Waiting for Mission progress…</p>;
  const [role, used, reserved, recovery, evidence, active] = m.native?.split("/") ?? [];
  const qa = qaProgress(m);
  const commit = m.phase === "merged" ? "Merged" : m.phase === "landed" ? "Landed" : "Candidate";
  const segments = Math.min(24, m.maxWaves);
  const filled = Math.round((m.wave / m.maxWaves) * segments);
  return (
    <section aria-label="Mission progress" className="text-xs tabular-nums text-ink-300">
      <div className="flex flex-wrap items-baseline justify-between gap-1">
        <span className="font-medium text-ink-100">{m.native ? "Attempt" : "Wave"} {m.wave} of {m.maxWaves}</span>
        <span>{m.vmCreatesLeft} VMs · {m.vmMinutesLeft} min left</span>
      </div>
      <div className="mt-2 flex gap-1" aria-hidden>
        {Array.from({ length: segments }, (_, index) => (
          <span key={index} className={`h-1.5 flex-1 rounded-full ${index < filled ? "bg-run" : "bg-ink-700"}`} />
        ))}
      </div>
      {m.native && (
        <div className="mt-3 space-y-1">
          <p className="text-ink-100">{roles[role]}{Number(active) > 1 && ` · ${active} active`}</p>
          <p>{used} min used · {reserved} min reserved</p>
          {epic.sha && <p>{commit} <code>{epic.sha.slice(0, 8)}</code> · {evidence === "1" ? "Evidence in T3" : "Evidence pending"}</p>}
          {recovery !== "none" && <p>Recovery · {recovery}</p>}
          {detail && !isTerminal(epic.status) && <p>Pause, steer or stop in the T3 parent conversation.</p>}
        </div>
      )}
      {qa && <p className="mt-1 text-ink-100">{qa}</p>}
      {detail && (m.itemId || m.publishMode) && (
        <div className="mt-3 flex flex-wrap justify-between gap-1.5">
          {m.itemId && <span className="min-w-0 break-all">Item {m.itemId}</span>}
          {m.publishMode && <span>{landings[m.publishMode]}</span>}
        </div>
      )}
      {detail && (
        <div className="mt-3 flex flex-wrap justify-between gap-1.5">
          <span>Revision {m.revision}</span>
          <span>{m.steeringRevision ? `Steering revision ${m.steeringRevision}` : "No steering received"}</span>
        </div>
      )}
    </section>
  );
}
