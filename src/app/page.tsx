import { MissionControl } from "@/components/MissionControl";
import type { EpicsResponse } from "@/components/types";
import { getReader } from "@/lib/board";
import { boardMode, passcode, seedAllowed } from "@/lib/config";
import { listEpics } from "@/lib/queries";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export default async function Home() {
  let initial: EpicsResponse | null = null;
  let initialError: string | undefined;
  try {
    const result = await listEpics(getReader(), { status: "all", limit: 200 });
    initial = { ok: true, mode: boardMode(), fetchedAt: new Date().toISOString(), ...result };
  } catch (error) {
    console.error("[t3-board] initial load failed:", (error as Error).message);
    initialError = "The board didn’t answer. Retrying…";
  }
  return <MissionControl initial={initial} initialError={initialError} seedEnabled={seedAllowed()} passcodeEnabled={Boolean(passcode())} />;
}
