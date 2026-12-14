/**
 * The daily chess check: for each tournament with a `lichess` block, find its broadcasts on Lichess,
 * work out its playing days and write data/chess/days/<id>.json. No AI.
 *
 *   bun run check-chess
 *
 * Exits 1 when any tournament has a problem (a started tournament with no times, broadcasts that
 * disagree, Lichess unreachable); the days of every other tournament are still written, and a failed
 * tournament keeps its last good days file. The workflow then deploys and shows "Last check failed".
 */
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { DEFAULT_DATA_DIR } from "../feeds";
import { matchBroadcasts, numberDays, playingDays, type DaysFile, type LichessBroadcast, type LichessTour } from "./lichess";
import { DAYS_DIR, loadDays, loadTournaments, type Tournament } from "./tournaments";

export interface LichessClient {
  search(q: string): Promise<LichessTour[]>;
  broadcast(id: string): Promise<LichessBroadcast>;
}

/** Lichess asks for one request at a time; the pause keeps it gentle. */
export function lichessClient(pauseMs = 1000): LichessClient {
  const get = async (path: string) => {
    await Bun.sleep(pauseMs);
    const res = await fetch(`https://lichess.org${path}`, {
      headers: { Accept: "application/json", "User-Agent": "calendar-feeds (github.com/jasoncarr95/calendar-feeds)" },
      signal: AbortSignal.timeout(30_000),
    });
    if (!res.ok) throw new Error(`Lichess ${path}: HTTP ${res.status}`);
    return res.json() as Promise<any>;
  };
  return {
    async search(q) {
      const tours: LichessTour[] = [];
      for (let page = 1; page <= 3; page++) {
        const body = await get(`/api/broadcast/search?q=${encodeURIComponent(q)}&page=${page}`);
        tours.push(...body.currentPageResults.map((r: { tour: LichessTour }) => r.tour));
        if (!body.nextPage) break;
      }
      return tours;
    },
    async broadcast(id) {
      const body = await get(`/api/broadcast/${encodeURIComponent(id)}`);
      return { tour: body.tour, rounds: body.rounds ?? [] };
    },
  };
}

const today = (now: Date, tz: string) => now.toLocaleDateString("en-CA", { timeZone: tz });
const plusDays = (date: string, n: number) =>
  new Date(Date.parse(`${date}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);

export type Outcome =
  | { id: string; status: "skipped"; why: string }
  | { id: string; status: "waiting" | "updated" | "unchanged"; days: number }
  | { id: string; status: "failed"; problem: string };

/** Check one tournament; returns the new days file to write, if any. */
export async function checkTournament(
  t: Tournament,
  client: LichessClient,
  now: Date,
  stored?: DaysFile,
): Promise<{ outcome: Outcome; write?: DaysFile }> {
  const id = t.id;
  if (!t.lichess) return { outcome: { id, status: "skipped", why: "no lichess search" } };
  const day = today(now, t.timezone);
  if (day > plusDays(t.endDate, 3)) return { outcome: { id, status: "skipped", why: "ended" } };
  const started = day >= t.startDate;
  try {
    const matched = matchBroadcasts(t, await client.search(t.lichess.search));
    const broadcasts: LichessBroadcast[] = [];
    for (const tour of matched) broadcasts.push(await client.broadcast(tour.id));
    const fresh = playingDays(t, broadcasts);
    if (fresh.length === 0) {
      if (started)
        return {
          outcome: { id, status: "failed", problem: matched.length ? "started, but no round on Lichess has a firm start" : `started, but no Lichess broadcast matches "${t.lichess.search}"` },
        };
      return { outcome: { id, status: "waiting", days: 0 } };
    }
    const next = numberDays(t, fresh, stored);
    const same = JSON.stringify(next) === JSON.stringify(stored);
    return { outcome: { id, status: same ? "unchanged" : "updated", days: next.days.length }, write: same ? undefined : next };
  } catch (err) {
    return { outcome: { id, status: "failed", problem: (err as Error).message } };
  }
}

export async function checkChess(opts: { dataDir?: string; client?: LichessClient; now?: Date } = {}): Promise<Outcome[]> {
  const dataDir = opts.dataDir ?? DEFAULT_DATA_DIR;
  const client = opts.client ?? lichessClient();
  const now = opts.now ?? new Date();
  const outcomes: Outcome[] = [];
  for (const t of await loadTournaments(dataDir)) {
    const { outcome, write } = await checkTournament(t, client, now, await loadDays(dataDir, t.id));
    if (write) {
      await mkdir(join(dataDir, DAYS_DIR), { recursive: true });
      await Bun.write(join(dataDir, DAYS_DIR, `${t.id}.json`), JSON.stringify(write, null, 2) + "\n");
    }
    outcomes.push(outcome);
  }
  return outcomes;
}

if (import.meta.main) {
  const outcomes = await checkChess();
  for (const o of outcomes) {
    const detail = o.status === "failed" ? o.problem : o.status === "skipped" ? o.why : `${o.days} days`;
    console.log(`${o.id}: ${o.status} (${detail})`);
  }
  if (outcomes.length === 0) console.log("No tournaments to check.");
  if (outcomes.some((o) => o.status === "failed")) {
    console.error("Chess check failed; the last good days were kept.");
    process.exit(1);
  }
}
