import { shortSha } from "@/lib/format";
import type { RuntimeKind } from "@/lib/steps";

const base =
  "relative z-10 inline-flex min-h-11 items-center gap-1.5 rounded-lg px-2.5 text-[12px] font-medium ring-1 ring-inset transition-colors active:scale-[0.98]";

export function PrChip({ href, number }: { href: string; number?: string }) {
  return (
    <a href={href} target="_blank" rel="noreferrer noopener" className={`${base} pointer-events-auto bg-ink-800 text-ink-100 ring-ink-600 hover:bg-ink-700`}>
      <svg viewBox="0 0 16 16" className="h-3.5 w-3.5 fill-current" aria-hidden>
        <path d="M5 3.25a2.25 2.25 0 1 1-3 2.122v5.256a2.251 2.251 0 1 1-1.5 0V5.372A2.25 2.25 0 1 1 5 3.25Zm5.677-.177L9.573.677A.25.25 0 0 1 10 .854V2.5h1A2.5 2.5 0 0 1 13.5 5v5.628a2.251 2.251 0 1 1-1.5 0V5a1 1 0 0 0-1-1h-1v1.646a.25.25 0 0 1-.427.177L7.177 3.427a.25.25 0 0 1 0-.354ZM3.75 2.5a.75.75 0 1 0 0 1.5.75.75 0 0 0 0-1.5Zm0 9.5a.75.75 0 1 0 0 1.5.75.75 0 0 0 0-1.5Zm8.25.75a.75.75 0 1 0 1.5 0 .75.75 0 0 0-1.5 0Z" transform="translate(1 0)" />
      </svg>
      {number ? `PR #${number}` : "Pull request"}
    </a>
  );
}

export function PreviewChip({ href }: { href: string }) {
  return (
    <a href={href} target="_blank" rel="noreferrer noopener" className={`${base} pointer-events-auto bg-run/10 text-run ring-run/30 hover:bg-run/15`}>
      <svg viewBox="0 0 24 24" className="h-3.5 w-3.5 fill-current" aria-hidden>
        <path d="M12 2 2 20h20L12 2Z" />
      </svg>
      Preview
    </a>
  );
}

/** SWARM: the GitHub compare view of a published wave. */
export function CompareChip({ href }: { href: string }) {
  return (
    <a href={href} target="_blank" rel="noreferrer noopener" className={`${base} pointer-events-auto bg-ink-800 text-ink-100 ring-ink-600 hover:bg-ink-700`}>
      <svg viewBox="0 0 24 24" className="h-3.5 w-3.5" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
        <path d="M7 4v12M17 8v12M4 13l3 3 3-3M14 11l3-3 3 3" />
      </svg>
      Compare
    </a>
  );
}

export function ShaChip({ sha, merged }: { sha: string; merged?: boolean }) {
  return (
    <span className={`${base} pointer-events-none bg-ink-900 font-mono text-[11.5px] ring-ink-700 ${merged ? "text-ship" : "text-ink-300"}`} title={sha}>
      {merged ? "⎇ " : "#"}
      {shortSha(sha)}
    </span>
  );
}

/** Compact inline badge showing where a step runs: local (Mac mini), cloud VM (boat.dev), or remote. */
export function WhereBadge({ where, kind, sandboxId }: { where: string; kind?: RuntimeKind; sandboxId?: string }) {
  const isCloud = kind === "cloud" || where.toLowerCase().includes("boat");
  const isRemote = kind === "remote";
  const tone = isCloud
    ? "bg-run/10 text-run ring-run/25"
    : isRemote
      ? "bg-ink-800 text-ink-200 ring-ink-600"
      : "bg-ink-800/80 text-ink-300 ring-ink-700/80";
  const title = sandboxId ? `${where} (${sandboxId})` : isCloud ? `Cloud VM · ${where}` : isRemote ? `Remote · ${where}` : `Local · ${where}`;

  return (
    <span className={`inline-flex shrink-0 items-center gap-1 rounded-md px-1.5 py-0.5 text-[10.5px] font-medium ring-1 ring-inset ${tone}`} title={title}>
      {isCloud ? (
        <svg viewBox="0 0 24 24" className="h-3 w-3 shrink-0" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
          <path d="M17.5 19H9a7 7 0 1 1 6.71-9h1.79a4.5 4.5 0 1 1 0 9Z" />
        </svg>
      ) : (
        <svg viewBox="0 0 24 24" className="h-3 w-3 shrink-0" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
          <rect x="3" y="4" width="18" height="12" rx="2" />
          <path d="M8 20h8M12 16v4" />
        </svg>
      )}
      <span className="max-w-[110px] truncate">{where}</span>
    </span>
  );
}
