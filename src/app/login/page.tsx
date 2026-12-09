import { redirect } from "next/navigation";
import { safeNext } from "@/lib/auth";
import { passcode } from "@/lib/config";

export const dynamic = "force-dynamic";

export const metadata = { title: "Unlock · Mission Control" };

export default async function LoginPage({ searchParams }: { searchParams: Promise<{ next?: string; error?: string }> }) {
  const params = await searchParams;
  const next = safeNext(params.next);
  if (!passcode()) redirect(next);
  const failed = params.error === "1";

  return (
    <main className="pl-safe pr-safe pt-safe pb-safe flex min-h-dvh items-center justify-center">
      <div className="w-full max-w-[360px] py-10">
        <div className="flex flex-col items-center text-center">
          <img src="/icon.svg" alt="" width={64} height={64} className="h-16 w-16 rounded-2xl shadow-[0_0_40px_rgb(56_214_245/0.15)]" />
          <h1 className="mt-5 text-[22px] font-semibold tracking-tight text-ink-100">Mission Control</h1>
          <p className="mt-1 text-[14px] text-ink-400">Enter the passcode to continue.</p>
        </div>
        <form action="/api/auth/login" method="post" className="mt-8 space-y-3">
          <input type="hidden" name="next" value={next} />
          <label htmlFor="passcode" className="sr-only">
            Passcode
          </label>
          <input
            id="passcode"
            name="passcode"
            type="password"
            inputMode="text"
            autoComplete="current-password"
            autoFocus
            required
            placeholder="Passcode"
            aria-invalid={failed || undefined}
            aria-describedby={failed ? "passcode-error" : undefined}
            className={`h-13 w-full rounded-xl bg-ink-900 px-4 text-[16px] text-ink-100 placeholder:text-ink-500 ring-1 ring-inset outline-none focus:ring-2 focus:ring-run ${
              failed ? "ring-stop/60" : "ring-ink-700"
            }`}
          />
          {failed && (
            <p id="passcode-error" className="text-[13px] text-stop" role="alert">
              That passcode didn’t match.
            </p>
          )}
          <button type="submit" className="h-13 w-full rounded-xl bg-ink-100 text-[15px] font-semibold text-ink-950 transition active:scale-[0.99]">
            Unlock
          </button>
        </form>
      </div>
    </main>
  );
}
