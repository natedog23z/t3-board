"use client";

import { useState } from "react";
import { controlRequest, type Mission, type MissionAction } from "@/lib/mission";
import type { EpicSummary } from "@/lib/queries";
import { isTerminal } from "@/lib/steps";

const actions = { pause: "Pause", resume: "Resume", steer: "Steer", stop: "Stop" };

export function MissionProgress({ epic, detail = false }: { epic: EpicSummary; detail?: boolean }) {
  const m = epic.mission;
  if (!m) return <p className="text-xs text-ink-400">Waiting for Mission progress…</p>;
  const [role, used, reserved, recovery, evidence, active] = m.native?.split("/") ?? [];
  const models: Record<string, string> = {
    plan: "Planning · Neon High", code: "Coding · Opus 5.5 High", hill: "Hill climb · Astra 6.3 Persistent",
    qa: "Review · Astra 6.3 High", idle: "Coordinator · Astra 6.3 Persistent",
  };
  const controls = !m.native && detail && m.repo && !isTerminal(epic.status) &&
    (epic.status === "running" || m.phase === "paused") &&
    ["deciding", "running", "paused", "final-qa"].includes(m.phase);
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
          <p className="text-ink-100">{models[role]}{Number(active) > 1 && ` · ${active} active`}</p>
          <p>{used} min used · {reserved} min reserved</p>
          {epic.sha && <p>Candidate <code>{epic.sha.slice(0, 8)}</code> · {evidence === "1" ? "Evidence in T3" : "Evidence pending"}</p>}
          {recovery !== "none" && <p>Recovery · {recovery}</p>}
          {detail && !isTerminal(epic.status) && <p>Pause, steer or stop in the T3 parent conversation.</p>}
        </div>
      )}
      {detail && (
        <div className="mt-3 flex flex-wrap justify-between gap-1.5">
          <span>Revision {m.revision}</span>
          <span>{m.steeringRevision ? `Steering revision ${m.steeringRevision}` : "No steering received"}</span>
        </div>
      )}
      {controls && <MissionActions key={epic.id} mission={m} />}
    </section>
  );
}

function MissionActions({ mission: m }: { mission: Mission }) {
  const [text, setText] = useState("");
  const [action, setAction] = useState<MissionAction>();
  const [receipt, setReceipt] = useState<{ revision: number; copied: boolean; json: string }>();
  const choices: MissionAction[] = [m.phase === "paused" ? "resume" : "pause", ...(m.wave < m.maxWaves ? ["steer" as const] : []), "stop"];
  const selected = action && choices.includes(action) ? action : undefined;
  const current = receipt?.revision === m.revision ? receipt : undefined;

  async function copy(action: MissionAction) {
    const requestId = Array.from(crypto.getRandomValues(new Uint8Array(16)), b => b.toString(16).padStart(2, "0")).join("");
    const request = controlRequest(m, action, requestId, text);
    if (!request) return;
    const json = JSON.stringify(request, null, 2);
    try {
      await navigator.clipboard.writeText(json);
      setReceipt({ revision: m.revision, copied: true, json });
    } catch {
      setReceipt({ revision: m.revision, copied: false, json });
    }
  }

  return (
    <div className="mt-4 border-t border-ink-700 pt-3">
      <p className="font-medium text-ink-100">Prepare a T3 request · <span className="break-all font-mono">{m.repo}</span></p>
      <p className="mt-1 leading-relaxed">Paste the input into <code>mission-control</code> in T3 and confirm there. Copying leaves the mission unchanged.</p>
      <div className="mt-2 flex gap-2">
        {choices.map((key) => (
          <button key={key} type="button" aria-pressed={selected === key} onClick={() => { setAction(key); setReceipt(undefined); }}
            className={`min-h-11 flex-1 rounded-lg ring-1 ring-inset focus-visible:outline-2 focus-visible:outline-run ${selected === key ? "bg-run/10 ring-run" : "bg-ink-800 ring-ink-600 hover:bg-ink-700"} ${key === "stop" ? "text-stop" : "text-ink-100"}`}>
            {actions[key]}
          </button>
        ))}
      </div>
      {selected === "steer" && (
        <textarea className="mt-2 block w-full rounded-lg bg-ink-800 p-3 text-base text-ink-100 ring-1 ring-ink-600" rows={3}
          placeholder="Direction for the next available wave" aria-label="Steering direction" maxLength={2000} value={text}
          onChange={(e) => { setText(e.target.value); setReceipt(undefined); }} />
      )}
      {selected && (
        <button type="button" disabled={selected === "steer" && !text.trim()} onClick={() => void copy(selected)}
          className="mt-2 min-h-11 w-full rounded-lg bg-run/10 font-semibold text-run ring-1 ring-inset ring-run/30 disabled:opacity-40">
          Copy {selected} input for revision {m.revision}
        </button>
      )}
      <div role="status" className="mt-1 leading-relaxed">
        {current?.copied && "Copied. Check T3 for the accepted revision."}
        {receipt && !current && "Mission updated. Generate a fresh request before submitting."}
        {current && !current.copied && (
          <label>Select and copy this input manually.
            <textarea className="mt-2 block w-full rounded-lg bg-ink-800 p-2 font-mono" rows={7} readOnly onFocus={(e) => e.target.select()} value={current.json} />
          </label>
        )}
      </div>
    </div>
  );
}
