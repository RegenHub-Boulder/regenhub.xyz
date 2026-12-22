import Link from "next/link";
import type { PublicPresence } from "@/lib/presence";
import type { CollectiveEvent } from "@/lib/regenos/events";
import { HUB_TZ } from "@/lib/presenceLimits";
import { nightTitle } from "@/lib/seriesEvents";
import { QrCode } from "@/components/presence/QrCode";

const time = (iso: string) =>
  new Date(iso).toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit", timeZone: HUB_TZ });
const when = (iso: string) =>
  new Date(iso).toLocaleString("en-US", { weekday: "short", month: "short", day: "numeric", hour: "numeric", minute: "2-digit", timeZone: HUB_TZ });

export interface HubWallProps {
  now: Date;
  /** Null before migration 080 runs or when the read failed. */
  people: PublicPresence[] | null;
  /** The next nights (lib/seriesEvents.ts); null when Techne couldn't be read. */
  nights: CollectiveEvent[] | null;
  freeDayUrl: string;
  /** True when opened by a signed-in hub member (not kiosk token mode). */
  isMemberView?: boolean;
}

/**
 * The hub wall (T-663): a screen in the hub, read from across the room. Who's in and what they're working on, the
 * next nights, and a QR code for a visitor's free day. Names, lines and times only: what lib/presence.ts lets out.
 */
export function HubWall({ now, people, nights, freeDayUrl, isMemberView = false }: HubWallProps) {
  const today = now.toLocaleDateString("en-US", { weekday: "long", month: "long", day: "numeric", timeZone: HUB_TZ });
  const display = freeDayUrl.replace(/^https?:\/\//, "");
  return (
    <main className="min-h-screen px-8 py-10 lg:px-16 lg:py-14 max-w-7xl mx-auto grid gap-12 lg:grid-cols-[1fr_22rem]" data-testid="hub-wall">
      <section>
        <div className="flex flex-wrap items-baseline justify-between gap-4">
          <p className="text-muted text-lg">RegenHub · {today}</p>
          {isMemberView && (
            <Link
              href="/portal"
              className="text-sm text-muted hover:text-foreground transition-colors"
              data-testid="hub-wall-portal-link"
            >
              Check in / Portal →
            </Link>
          )}
        </div>
        <h1 className="text-5xl lg:text-6xl text-forest mt-2">Who&apos;s in the hub</h1>
        {people === null ? (
          <p className="text-2xl text-muted mt-10">Check-ins start soon.</p>
        ) : people.length === 0 ? (
          <p className="text-2xl text-muted mt-10">Nobody has checked in yet. Members: say you&apos;re here on your portal.</p>
        ) : (
          <ul className="mt-10 border-t border-rule" data-testid="hub-wall-people">
            {people.map((p, i) => (
              <li key={`${p.name}-${i}`} className="border-b border-rule py-5 flex items-center gap-5">
                {p.photoUrl ? (
                  // eslint-disable-next-line @next/next/no-img-element -- member photos come from many hosts
                  <img src={p.photoUrl} alt="" className="w-16 h-16 rounded-full object-cover shrink-0" />
                ) : (
                  <span aria-hidden className="w-16 h-16 rounded-full bg-tint shrink-0 grid place-items-center text-2xl text-muted">
                    {p.name.charAt(0)}
                  </span>
                )}
                <div className="min-w-0 flex-1">
                  <p className="text-3xl">{p.name}</p>
                  {p.workingOn && <p className="text-xl text-muted italic mt-1">{p.workingOn}</p>}
                </div>
                <p className="text-lg text-muted shrink-0">since {time(p.since)}</p>
              </li>
            ))}
          </ul>
        )}
      </section>

      <aside className="space-y-10">
        <section className="border border-rule p-6 text-center" data-testid="hub-wall-visitor">
          <p className="text-2xl">Visiting today?</p>
          <p className="text-lg text-muted mt-1">Say hi, and share what you&apos;re building. Your first day here is free.</p>
          <QrCode value={freeDayUrl} label={`QR code for ${display}`} className="w-48 h-48 mx-auto mt-5" />
          <p className="text-lg mt-3">{display}</p>
        </section>

        <section>
          <h2 className="text-2xl">Coming up</h2>
          {nights && nights.length > 0 ? (
            <ul className="mt-3 border-t border-rule">
              {nights.slice(0, 4).map((n) => (
                <li key={n.uri} className="border-b border-rule py-3">
                  <p className="text-lg">{nightTitle(n)}</p>
                  {n.startAt && <p className="text-muted">{when(n.startAt)}</p>}
                </li>
              ))}
            </ul>
          ) : (
            <p className="text-lg text-muted mt-3">See regenhub.xyz/events</p>
          )}
        </section>
      </aside>
    </main>
  );
}
