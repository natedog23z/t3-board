import { detectPipeline, type EpicStatus } from "@/lib/steps";

const STYLES: Record<EpicStatus, { label: string; cls: string; dot: string; pulse?: boolean }> = {
  running: { label: "Running", cls: "text-run bg-run/10 ring-run/30", dot: "bg-run", pulse: true },
  paused: { label: "Blocked", cls: "text-pause bg-pause/10 ring-pause/30", dot: "bg-pause" },
  merged: { label: "Merged", cls: "text-ship bg-ship/10 ring-ship/30", dot: "bg-ship" },
  completed: { label: "Done", cls: "text-done bg-done/10 ring-done/25", dot: "bg-done" },
  // SWARM partial-land: terminal (no pulse) but amber, with a stronger ring than "Blocked".
  partial: { label: "Partial land", cls: "text-pause bg-pause/15 ring-pause/60", dot: "bg-pause" },
  stopped: { label: "Stopped", cls: "text-stop bg-stop/10 ring-stop/30", dot: "bg-stop" },
  cancelled: { label: "Cancelled", cls: "text-ink-300 bg-ink-700/40 ring-ink-500/40", dot: "bg-ink-400" },
};

/** SWARM waves land on trunk without a PR: a shipped wave reads "Landed", not "Merged". */
export function statusLabel(status: EpicStatus, workflow?: string): string {
  if (status === "merged" && detectPipeline({ workflow }) === "swarm") return "Landed";
  return STYLES[status].label;
}

export function StatusBadge({ status, size = "sm", workflow }: { status: EpicStatus; size?: "sm" | "md"; workflow?: string }) {
  const s = STYLES[status];
  return (
    <span
      className={`inline-flex shrink-0 items-center gap-1.5 rounded-full font-semibold uppercase tracking-[0.08em] ring-1 ring-inset ${s.cls} ${
        size === "md" ? "px-2.5 py-1 text-[11px]" : "px-2 py-0.5 text-[10px]"
      }`}
    >
      <span className={`h-1.5 w-1.5 rounded-full ${s.dot} ${s.pulse ? "animate-pulse-soft" : ""}`} aria-hidden />
      {statusLabel(status, workflow)}
    </span>
  );
}
