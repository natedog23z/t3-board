export type { EpicDetail, EpicSummary, TimelineEntry } from "@/lib/queries";
export type { EpicStatus, StageProgress, StageState } from "@/lib/steps";

export interface EpicsResponse {
  ok: boolean;
  mode: string;
  fetchedAt: string;
  epics: import("@/lib/queries").EpicSummary[];
  channels: { path: string; count: number; active: number }[];
  error?: string;
}
