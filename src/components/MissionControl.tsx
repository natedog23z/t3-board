"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { relativeTime } from "@/lib/format";
import type { EpicSummary } from "@/lib/queries";
import { ACTIVE_STATUSES, SHIPPED_STATUSES } from "@/lib/steps";
import { EpicCard } from "./EpicCard";
import { EpicDetailSheet } from "./EpicDetailSheet";
import { swarmPods } from "./SwarmPodStrip";
import type { EpicsResponse } from "./types";

const POLL_MS = 3_000;
type Tab = "active" | "shipped" | "all";
type Conn = "live" | "syncing" | "offline";

const TABS: { key: Tab; label: string }[] = [
  { key: "active", label: "Active" },
  { key: "shipped", label: "Shipped" },
  { key: "all", label: "All" },
];

function inTab(epic: EpicSummary, tab: Tab): boolean {
  if (tab === "active") return ACTIVE_STATUSES.includes(epic.status);
  if (tab === "shipped") return SHIPPED_STATUSES.includes(epic.status);
  return true;
}

function readUrlState(): { tab: Tab; channel: string | null } {
  if (typeof window === "undefined") return { tab: "active", channel: null };
  const params = new URLSearchParams(window.location.search);
  const t = params.get("status");
  return { tab: t === "shipped" || t === "all" ? t : "active", channel: params.get("project") };
}

export function MissionControl({
  initial,
  initialError,
  seedEnabled,
  passcodeEnabled,
}: {
  initial: EpicsResponse | null;
  initialError?: string;
  seedEnabled: boolean;
  passcodeEnabled: boolean;
}) {
  const [data, setData] = useState<EpicsResponse | null>(initial);
  const [error, setError] = useState<string | null>(initialError ?? null);
  const [conn, setConn] = useState<Conn>(initial ? "live" : "syncing");
  const [tab, setTab] = useState<Tab>("active");
  const [channel, setChannel] = useState<string | null>(null);
  const [selected, setSelected] = useState<string | null>(null);
  const [refreshKey, setRefreshKey] = useState(0);
  const [now, setNow] = useState(() => Date.now());
  const [seeding, setSeeding] = useState(false);
  const inflight = useRef<AbortController | null>(null);
  const urlReady = useRef(false);

  // Filters live in the URL so a Home Screen launch or a shared link keeps them.
  useEffect(() => {
    const s = readUrlState();
    setTab(s.tab);
    setChannel(s.channel);
    urlReady.current = true;
  }, []);

  useEffect(() => {
    if (!urlReady.current) return;
    const params = new URLSearchParams(window.location.search);
    if (tab === "active") params.delete("status");
    else params.set("status", tab);
    if (channel) params.set("project", channel);
    else params.delete("project");
    const qs = params.toString();
    window.history.replaceState(null, "", qs ? `?${qs}` : window.location.pathname);
  }, [tab, channel]);

  const refresh = useCallback(async () => {
    inflight.current?.abort();
    const controller = new AbortController();
    inflight.current = controller;
    setConn("syncing");
    try {
      const res = await fetch("/api/epics?status=all&limit=200", { cache: "no-store", signal: controller.signal });
      if (res.status === 401) {
        window.location.href = `/login?next=${encodeURIComponent(window.location.pathname + window.location.search)}`;
        return;
      }
      const body = (await res.json()) as EpicsResponse;
      if (!res.ok || !body.ok) throw new Error(body.error ?? `HTTP ${res.status}`);
      setData(body);
      setError(null);
      setConn("live");
      setRefreshKey((k) => k + 1);
    } catch (err) {
      if ((err as Error).name === "AbortError") return;
      setError((err as Error).message);
      setConn("offline");
    } finally {
      setNow(Date.now());
    }
  }, []);

  // Poll every 7s while visible; refresh at once when the tab comes back or the network returns.
  useEffect(() => {
    let timer: ReturnType<typeof setInterval> | undefined;
    const start = () => {
      if (timer) clearInterval(timer);
      timer = setInterval(() => void refresh(), POLL_MS);
    };
    const stop = () => {
      if (timer) clearInterval(timer);
      timer = undefined;
    };
    const onVisibility = () => {
      if (document.visibilityState === "visible") {
        void refresh();
        start();
      } else {
        stop();
      }
    };
    const onOnline = () => void refresh();
    if (!initial) void refresh();
    if (document.visibilityState === "visible") start();
    document.addEventListener("visibilitychange", onVisibility);
    window.addEventListener("focus", onOnline);
    window.addEventListener("online", onOnline);
    const clock = setInterval(() => setNow(Date.now()), 15_000);
    return () => {
      stop();
      clearInterval(clock);
      document.removeEventListener("visibilitychange", onVisibility);
      window.removeEventListener("focus", onOnline);
      window.removeEventListener("online", onOnline);
      inflight.current?.abort();
    };
  }, [refresh, initial]);

  const epics = useMemo(() => data?.epics ?? [], [data]);
  const counts = useMemo(() => {
    const scoped = channel ? epics.filter((e) => e.channel === channel) : epics;
    return {
      active: scoped.filter((e) => inTab(e, "active")).length,
      shipped: scoped.filter((e) => inTab(e, "shipped")).length,
      all: scoped.length,
    };
  }, [epics, channel]);
  const visible = useMemo(
    () => epics.filter((e) => (!channel || e.channel === channel) && inTab(e, tab)),
    [epics, channel, tab],
  );
  const channels = data?.channels ?? [];
  const selectedSummary = selected ? epics.find((e) => e.id === selected) : undefined;
  const close = useCallback(() => setSelected(null), []);

  const seed = async () => {
    setSeeding(true);
    try {
      await fetch("/api/dev/seed", { method: "POST" });
      await refresh();
    } finally {
      setSeeding(false);
    }
  };

  const fetchedAt = data?.fetchedAt;
  const connText = conn === "offline" ? "Offline" : conn === "syncing" && !data ? "Syncing" : fetchedAt ? `Live · ${relativeTime(fetchedAt, now)}` : "Live";

  return (
    <div className="min-h-dvh">
      <header className="pt-safe sticky top-0 z-40 border-b border-ink-800/80 bg-ink-950/80 backdrop-blur-xl backdrop-saturate-150">
        <div className="pl-safe pr-safe mx-auto flex h-14 max-w-[1120px] items-center gap-3">
          <div className="flex min-w-0 items-center gap-2.5">
            <img src="/icon.svg" alt="" width={28} height={28} className="h-7 w-7 shrink-0 rounded-lg" />
            <div className="min-w-0 leading-tight">
              <h1 className="truncate text-[15px] font-semibold tracking-tight text-ink-100">Mission Control</h1>
              <div className="flex items-center gap-1.5 text-[11px] text-ink-400" aria-live="polite">
                <span
                  className={`h-1.5 w-1.5 rounded-full ${
                    conn === "offline" ? "bg-stop" : conn === "syncing" ? "bg-pause animate-pulse-soft" : "bg-ship animate-pulse-soft"
                  }`}
                  aria-hidden
                />
                <span className="truncate tabular-nums">{connText}</span>
              </div>
            </div>
          </div>
          <div className="ml-auto flex items-center gap-1">
            <button
              type="button"
              onClick={() => void refresh()}
              className="grid h-11 w-11 place-items-center rounded-full text-ink-300 hover:bg-ink-800 hover:text-ink-100 active:scale-95"
              aria-label="Refresh now"
              title="Refresh"
            >
              <svg viewBox="0 0 24 24" className={`h-[18px] w-[18px] ${conn === "syncing" ? "animate-spin" : ""}`} fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
                <path d="M21 12a9 9 0 1 1-2.64-6.36" />
                <path d="M21 3v6h-6" />
              </svg>
            </button>
            <a
              href="/inspect"
              className="grid h-11 w-11 place-items-center rounded-full text-ink-300 hover:bg-ink-800 hover:text-ink-100"
              aria-label="Open board inspector"
              title="Inspector"
            >
              <svg viewBox="0 0 24 24" className="h-[18px] w-[18px]" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
                <rect x="3" y="4" width="18" height="16" rx="2" />
                <path d="M3 9h18M9 9v11" />
              </svg>
            </a>
            {passcodeEnabled && (
              <form action="/api/auth/logout" method="post">
                <button type="submit" className="grid h-11 w-11 place-items-center rounded-full text-ink-300 hover:bg-ink-800 hover:text-ink-100" aria-label="Lock" title="Lock">
                  <svg viewBox="0 0 24 24" className="h-[18px] w-[18px]" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
                    <rect x="5" y="11" width="14" height="10" rx="2" />
                    <path d="M8 11V7a4 4 0 0 1 8 0v4" />
                  </svg>
                </button>
              </form>
            )}
          </div>
        </div>
      </header>

      <main className="pl-safe pr-safe pb-safe mx-auto max-w-[1120px]">
        <nav className="-mx-4 mt-3 overflow-x-auto px-4 no-scrollbar md:mx-0 md:px-0" aria-label="Projects">
          <div className="flex w-max gap-2 pb-1">
            {[{ path: null as string | null, count: epics.length, active: 0 }, ...channels].map((c) => {
              const on = channel === c.path;
              return (
                <button
                  key={c.path ?? "__all"}
                  type="button"
                  onClick={() => setChannel(c.path)}
                  aria-pressed={on}
                  className={`inline-flex h-11 items-center gap-2 rounded-full px-4 text-[13px] font-medium ring-1 ring-inset transition-colors active:scale-[0.98] ${
                    on ? "bg-ink-100 text-ink-950 ring-ink-100" : "bg-ink-900 text-ink-200 ring-ink-700 hover:bg-ink-800"
                  }`}
                >
                  <span className={c.path ? "font-mono text-[12.5px]" : ""}>{c.path ?? "All"}</span>
                  {c.path && c.active > 0 && (
                    <span className={`rounded-full px-1.5 text-[10.5px] font-semibold tabular-nums ${on ? "bg-ink-950/10 text-ink-950" : "bg-run/15 text-run"}`}>{c.active}</span>
                  )}
                </button>
              );
            })}
          </div>
        </nav>

        <div className="mt-2 flex items-center gap-3">
          <div role="tablist" aria-label="Status" className="grid flex-1 grid-cols-3 rounded-xl bg-ink-900 p-1 ring-1 ring-inset ring-ink-800 md:max-w-sm">
            {TABS.map((t) => (
              <button
                key={t.key}
                role="tab"
                type="button"
                aria-selected={tab === t.key}
                onClick={() => setTab(t.key)}
                className={`flex h-11 items-center justify-center gap-1.5 rounded-lg text-[13px] font-semibold transition-colors ${
                  tab === t.key ? "bg-ink-700 text-ink-100 shadow-sm" : "text-ink-400 hover:text-ink-200"
                }`}
              >
                {t.label}
                <span className="text-[11px] font-medium tabular-nums text-ink-400">{counts[t.key]}</span>
              </button>
            ))}
          </div>
        </div>

        {error && (
          <div className="mt-3 rounded-xl bg-stop/10 px-3.5 py-3 text-[13px] text-stop ring-1 ring-inset ring-stop/25" role="alert">
            {data ? "Couldn’t refresh — showing the last update. " : "Couldn’t reach the board. "}
            <span className="text-stop/80">{error}</span>
          </div>
        )}

        <section className="mt-3 grid grid-cols-1 gap-3 pb-8 md:grid-cols-2" aria-label="Epics">
          {visible.map((epic) => (
            <EpicCard key={epic.id} epic={epic} now={now} onOpen={setSelected} selected={epic.id === selected} pods={swarmPods(epic, epics)} />
          ))}
        </section>

        {data && visible.length === 0 && (
          <div className="mx-auto max-w-sm py-16 text-center">
            <div className="mx-auto grid h-12 w-12 place-items-center rounded-2xl bg-ink-900 ring-1 ring-ink-700">
              <span className="h-2 w-2 rounded-full bg-ink-500" />
            </div>
            <p className="mt-4 text-[15px] font-semibold text-ink-200">
              {epics.length === 0 ? "No relay events yet" : tab === "active" ? "Nothing in flight" : tab === "shipped" ? "Nothing shipped yet" : "Nothing here"}
            </p>
            <p className="mt-1 text-[13px] leading-relaxed text-ink-400">
              {epics.length === 0
                ? "Point t3-relay at /api/t3-relay and workflows will appear here as they run."
                : "Try another project or status tab."}
            </p>
            {epics.length === 0 && seedEnabled && (
              <button
                type="button"
                onClick={() => void seed()}
                disabled={seeding}
                className="mt-5 inline-flex h-11 items-center rounded-full bg-ink-100 px-5 text-[13px] font-semibold text-ink-950 disabled:opacity-60"
              >
                {seeding ? "Seeding…" : "Load sample epics"}
              </button>
            )}
          </div>
        )}
      </main>

      {selected && (
        <EpicDetailSheet
          id={selected}
          summary={selectedSummary}
          refreshKey={refreshKey}
          now={now}
          onClose={close}
          pods={selectedSummary && swarmPods(selectedSummary, epics)}
          onOpen={setSelected}
        />
      )}
    </div>
  );
}
