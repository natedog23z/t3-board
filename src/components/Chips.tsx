import { shortSha } from "@/lib/format";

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

export function ShaChip({ sha, merged }: { sha: string; merged?: boolean }) {
  return (
    <span className={`${base} pointer-events-none bg-ink-900 font-mono text-[11.5px] ring-ink-700 ${merged ? "text-ship" : "text-ink-300"}`} title={sha}>
      {merged ? "⎇ " : "#"}
      {shortSha(sha)}
    </span>
  );
}
