"use client";

import { useMemo, useState } from "react";
import { clockTime, relativeTime, shortSha } from "@/lib/format";
import type { SwarmBoardMessage, SwarmMessageKind } from "@/lib/swarm-pilot";

const KIND_STYLE: Record<SwarmMessageKind, { label: string; cls: string; border: string }> = {
  checkpoint: { label: "Checkpoint", cls: "bg-ship/15 text-ship ring-ship/30", border: "border-l-ship" },
  warning: { label: "Warning", cls: "bg-pause/15 text-pause ring-pause/30", border: "border-l-pause" },
  "dead-end": { label: "Dead end", cls: "bg-stop/15 text-stop ring-stop/30", border: "border-l-stop" },
  finding: { label: "Finding", cls: "bg-run/15 text-run ring-run/30", border: "border-l-run/70" },
  interface: { label: "Interface", cls: "bg-done/15 text-done ring-done/30", border: "border-l-done" },
  directive: { label: "Directive", cls: "bg-pause/20 text-pause ring-pause/40", border: "border-l-pause" },
  question: { label: "Question", cls: "bg-ink-700/80 text-ink-100 ring-ink-500/50", border: "border-l-ink-400" },
  reply: { label: "Reply", cls: "bg-ink-700/60 text-ink-200 ring-ink-600/50", border: "border-l-ink-500" },
  status: { label: "Status", cls: "bg-ink-800 text-ink-400 ring-ink-700", border: "border-l-ink-700" },
};

type KindFilter = "all" | "checkpoint" | "warning" | "dead-end" | "finding";

export function SwarmMessageBoard({
  messages,
  repo,
  now,
}: {
  messages: SwarmBoardMessage[];
  repo?: string;
  now: number;
}) {
  const [kindFilter, setKindFilter] = useState<KindFilter>("all");
  const [senderFilter, setSenderFilter] = useState<string>("all");
  const [newestFirst, setNewestFirst] = useState(false);

  const senders = useMemo(() => {
    const unique = new Set<string>();
    for (const m of messages) unique.add(m.from);
    return [...unique];
  }, [messages]);

  const filtered = useMemo(() => {
    const list = messages.filter((m) => {
      if (kindFilter !== "all" && m.kind !== kindFilter) return false;
      if (senderFilter !== "all" && m.from !== senderFilter) return false;
      return true;
    });
    return newestFirst ? [...list].reverse() : list;
  }, [messages, kindFilter, senderFilter, newestFirst]);

  if (messages.length === 0) {
    return <p className="text-[13px] text-ink-400">No board messages yet.</p>;
  }

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center gap-1.5">
        {(
          [
            ["all", `All (${messages.length})`],
            ["checkpoint", "Checkpoints"],
            ["warning", "Warnings"],
            ["dead-end", "Dead ends"],
            ["finding", "Findings"],
          ] as [KindFilter, string][]
        ).map(([key, label]) => (
          <button
            key={key}
            type="button"
            onClick={() => setKindFilter(key)}
            className={`rounded-full px-2.5 py-1 text-[11px] font-medium transition-colors ${
              kindFilter === key
                ? "bg-ink-100 text-ink-950"
                : "bg-ink-800/80 text-ink-300 ring-1 ring-inset ring-ink-700 hover:bg-ink-800"
            }`}
          >
            {label}
          </button>
        ))}
        <button
          type="button"
          onClick={() => setNewestFirst((v) => !v)}
          className="ml-auto rounded-full bg-ink-800/80 px-2.5 py-1 font-mono text-[10.5px] text-ink-300 ring-1 ring-inset ring-ink-700 hover:bg-ink-800"
          title="Toggle message order"
        >
          {newestFirst ? "Newest ↓" : "Oldest ↑"}
        </button>
      </div>

      {senders.length > 1 && (
        <div className="flex flex-wrap items-center gap-1.5">
          <button
            type="button"
            onClick={() => setSenderFilter("all")}
            className={`rounded-md px-2 py-0.5 font-mono text-[11px] ${
              senderFilter === "all" ? "bg-run/20 text-run ring-1 ring-inset ring-run/40" : "bg-ink-850 text-ink-400 hover:text-ink-200"
            }`}
          >
            all agents
          </button>
          {senders.map((sender) => (
            <button
              key={sender}
              type="button"
              onClick={() => setSenderFilter(sender === senderFilter ? "all" : sender)}
              className={`rounded-md px-2 py-0.5 font-mono text-[11px] ${
                senderFilter === sender
                  ? "bg-run/20 text-run ring-1 ring-inset ring-run/40"
                  : "bg-ink-850 text-ink-400 hover:text-ink-200"
              }`}
            >
              {sender}
            </button>
          ))}
        </div>
      )}

      {filtered.length === 0 ? (
        <p className="rounded-xl border border-ink-800 bg-ink-950/40 p-3 text-[12.5px] text-ink-400">
          No messages match the current filters.
        </p>
      ) : (
        <ol className="space-y-2.5">
          {filtered.map((m) => {
            const style = KIND_STYLE[m.kind] ?? KIND_STYLE.finding;
            return (
              <li
                key={m.seq}
                className={`rounded-xl border border-ink-800 border-l-2 bg-ink-950/55 p-3 ${style.border}`}
              >
                <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                  <span className="font-mono text-[10.5px] text-ink-500">#{m.seq}</span>
                  <span className="font-mono text-[12px] font-semibold text-ink-100">{m.from}</span>
                  {m.to !== "all" && (
                    <span className="font-mono text-[11px] text-ink-400">→ {m.to}</span>
                  )}
                  <span
                    className={`rounded-full px-2 py-px text-[10px] font-semibold uppercase tracking-[0.06em] ring-1 ring-inset ${style.cls}`}
                  >
                    {style.label}
                  </span>
                  <time
                    className="ml-auto shrink-0 text-[11px] tabular-nums text-ink-500"
                    dateTime={m.at}
                    title={clockTime(m.at)}
                  >
                    {relativeTime(m.at, now)}
                  </time>
                </div>

                <p className="mt-1.5 whitespace-pre-wrap break-words text-[13px] leading-relaxed text-ink-200">
                  {m.body}
                </p>

                {(m.sha || m.files.length > 0) && (
                  <div className="mt-2 flex flex-wrap items-center gap-1.5">
                    {m.sha &&
                      (repo ? (
                        <a
                          href={`https://github.com/${repo}/commit/${m.sha}`}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="inline-flex items-center gap-1 rounded-md bg-ship/12 px-2 py-0.5 font-mono text-[11px] text-ship ring-1 ring-inset ring-ship/30 hover:bg-ship/20"
                        >
                          {shortSha(m.sha, 8)} ↗
                        </a>
                      ) : (
                        <span className="rounded-md bg-ink-800 px-2 py-0.5 font-mono text-[11px] text-ink-300">
                          {shortSha(m.sha, 8)}
                        </span>
                      ))}
                    {m.files.map((file) => (
                      <span
                        key={file}
                        className="rounded bg-ink-800/90 px-1.5 py-0.5 font-mono text-[10.5px] text-ink-300 ring-1 ring-inset ring-ink-700/80"
                      >
                        {file}
                      </span>
                    ))}
                  </div>
                )}
              </li>
            );
          })}
        </ol>
      )}
    </div>
  );
}
