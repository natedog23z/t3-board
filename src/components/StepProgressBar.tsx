import type { StageProgress, StageState } from "@/lib/steps";

const BAR: Record<StageState, string> = {
  completed: "bg-ship/80",
  active: "bg-run animate-pulse-soft",
  blocked: "bg-pause",
  failed: "bg-stop",
  pending: "bg-ink-700",
};

const TEXT: Record<StageState, string> = {
  completed: "text-ink-200",
  active: "text-run",
  blocked: "text-pause",
  failed: "text-stop",
  pending: "text-ink-500",
};

const STATE_WORD: Record<StageState, string> = {
  completed: "done",
  active: "in progress",
  blocked: "blocked",
  failed: "failed",
  pending: "pending",
};

export function StepProgressBar({ progress, size = "sm" }: { progress: StageProgress[]; size?: "sm" | "lg" }) {
  const summary = progress.map((p) => `${p.label} ${STATE_WORD[p.state]}`).join(", ");
  return (
    <ol
      className="grid gap-1"
      style={{ gridTemplateColumns: `repeat(${Math.max(progress.length, 1)}, minmax(0, 1fr))` }}
      aria-label={`Progress: ${summary}`}
    >
      {progress.map((p) => (
        <li key={p.stage} className="min-w-0">
          <div className="relative">
            <div className={`${size === "lg" ? "h-2" : "h-1.5"} rounded-full ${BAR[p.state]}`} aria-hidden />
            {p.rounds > 1 && (
              <span
                className="absolute -top-[7px] right-0 rounded-full bg-ink-950 px-1 font-mono text-[9.5px] font-semibold leading-[14px] text-ink-100 ring-1 ring-ink-600"
                title={`${p.rounds} rounds`}
              >
                ×{p.rounds}
              </span>
            )}
          </div>
          <div
            className={`mt-1.5 truncate font-medium uppercase tracking-[0.06em] ${TEXT[p.state]} ${size === "lg" ? "text-[11px]" : "text-[10px]"}`}
          >
            {p.label}
          </div>
        </li>
      ))}
    </ol>
  );
}
