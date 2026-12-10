/**
 * Turn Lichess broadcasts into one timed entry per playing day.
 *
 * Pure functions here; the network lives in ./check.ts. Rules (design of 2026-12-01):
 * - a broadcast matches when it is level 5, its name holds the tournament's search phrase, its dates lie
 *   within the tournament's (one day of slack each side), and its section is the one named, or else is
 *   not a Women, Challengers, Amateurs, Swiss, Junior or lower-board ("31+") section;
 * - a round counts only with its own firm start (not `startsAfterPrevious`);
 * - days are grouped in the tournament's own time zone, and a day starts at its earliest round, rounded
 *   down to the half hour (Lichess sometimes lists the broadcast delay: early is harmless, late is not);
 * - two broadcasts running side by side on a day whose starts are more than an hour apart fail the check
 *   rather than guess (London 2026's Swiss would otherwise move the Masters' start).
 */
import type { Tournament } from "./tournaments";

export interface LichessTour {
  id: string;
  name: string;
  tier?: number;
  /** [first, last] round start, ms; one entry for a one-day broadcast */
  dates?: number[];
}
export interface LichessRound {
  id: string;
  name: string;
  startsAt?: number;
  startsAfterPrevious?: boolean;
}
export interface LichessBroadcast {
  tour: LichessTour;
  rounds: LichessRound[];
}

/** One playing day as stored in data/chess/days/<id>.json */
export interface PlayingDay {
  /** Given once, when the day first appears; never reused. The entry id is `<tournament id>-day-<n>`. */
  n: number;
  date: string;
  /** "HH:MM" in the tournament's time zone */
  startTime: string;
  /** e.g. "Round 3", or "Round 6 to Round 9" */
  label: string;
  tentative?: boolean;
  roundIds: string[];
}

export interface DaysFile {
  tournamentId: string;
  /** The next unused day number */
  nextNumber: number;
  days: PlayingDay[];
}

const DAY_MS = 86_400_000;
const EXCLUDED = /\b(women|girls|challengers?|amateurs?|swiss|junior|u\d+|under \d+)\b|\b\d+\+/i;
const TIEBREAK = /tie-?break|sudden.?death/i;

/** YYYY-MM-DD of an instant in a time zone */
export function localDate(ms: number, timeZone: string): string {
  return new Date(ms).toLocaleDateString("en-CA", { timeZone });
}

/** "HH:MM" of an instant in a time zone, rounded down to the half hour */
export function localHalfHour(ms: number, timeZone: string): string {
  const [h, m] = new Date(ms)
    .toLocaleTimeString("en-GB", { timeZone, hour: "2-digit", minute: "2-digit", hourCycle: "h23" })
    .split(":")
    .map(Number);
  return `${String(h).padStart(2, "0")}:${m < 30 ? "00" : "30"}`;
}

function shiftDate(date: string, days: number): string {
  return new Date(Date.parse(`${date}T00:00:00Z`) + days * DAY_MS).toISOString().slice(0, 10);
}

/** The broadcasts from a search that belong to this tournament's main event. */
export function matchBroadcasts(t: Tournament, tours: LichessTour[]): LichessTour[] {
  const phrase = t.lichess?.search;
  if (!phrase) return [];
  const from = shiftDate(t.startDate, -1);
  const to = shiftDate(t.endDate, 1);
  return tours.filter((tour) => {
    if (tour.tier !== 5 || !tour.name.includes(phrase) || !tour.dates?.length) return false;
    const first = localDate(tour.dates[0], t.timezone);
    const last = localDate(tour.dates.at(-1)!, t.timezone);
    if (first < from || last > to) return false;
    const rest = tour.name.slice(tour.name.indexOf(phrase) + phrase.length);
    if (t.lichess?.section) return rest.toLowerCase().includes(t.lichess.section.toLowerCase());
    return !EXCLUDED.test(rest);
  });
}

interface DayDraft {
  date: string;
  start: number;
  rounds: LichessRound[];
}

/**
 * Playing days from the matched broadcasts, without numbers yet, sorted by date.
 * Throws when two side-by-side broadcasts disagree about a day's start by more than an hour.
 */
export function playingDays(t: Tournament, broadcasts: LichessBroadcast[]): Omit<PlayingDay, "n">[] {
  // Per broadcast: each day's firm rounds
  const perBroadcast = broadcasts.map((b) => {
    const byDay = new Map<string, LichessRound[]>();
    for (const r of b.rounds) {
      if (r.startsAt === undefined || r.startsAfterPrevious) continue;
      const d = localDate(r.startsAt, t.timezone);
      byDay.set(d, [...(byDay.get(d) ?? []), r]);
    }
    return { name: b.tour.name, byDay };
  });

  const days = new Map<string, DayDraft>();
  const problems: string[] = [];
  for (const a of perBroadcast) {
    for (const [date, rounds] of a.byDay) {
      const day = days.get(date);
      const first = Math.min(...rounds.map((r) => r.startsAt!));
      if (!day) {
        days.set(date, { date, start: first, rounds: [...rounds] });
        continue;
      }
      const otherFirst = day.start;
      const otherLast = Math.max(...day.rounds.map((r) => r.startsAt!));
      const last = Math.max(...rounds.map((r) => r.startsAt!));
      const sideBySide = first <= otherLast && otherFirst <= last;
      if (sideBySide && Math.abs(first - otherFirst) > 60 * 60_000)
        problems.push(
          `${date}: "${a.name}" starts at ${localHalfHour(first, t.timezone)} but another matched broadcast at ${localHalfHour(otherFirst, t.timezone)}`,
        );
      day.start = Math.min(day.start, first);
      day.rounds.push(...rounds);
    }
  }
  if (problems.length) throw new Error(`${t.id}: Lichess broadcasts disagree:\n${problems.join("\n")}`);

  return [...days.values()]
    .sort((a, b) => a.date.localeCompare(b.date))
    .map((d) => {
      const rounds = [...d.rounds].sort((a, b) => a.startsAt! - b.startsAt!);
      // "Round 1" and "Round 1 | Armageddon" are one round for the label
      const names = [...new Set(rounds.map((r) => r.name.split(" | ")[0]))];
      return {
        date: d.date,
        startTime: localHalfHour(d.start, t.timezone),
        label: names.length === 1 ? names[0] : `${names[0]} to ${names.at(-1)}`,
        ...(rounds.every((r) => TIEBREAK.test(r.name)) ? { tentative: true } : {}),
        roundIds: [...new Set(rounds.map((r) => r.id))].sort(),
      };
    });
}

/**
 * Give each day its number: a day sharing any round id with a stored day keeps that day's number,
 * a new day takes the next unused one. Numbers are never reused.
 */
export function numberDays(t: Tournament, fresh: Omit<PlayingDay, "n">[], stored?: DaysFile): DaysFile {
  let next = stored?.nextNumber ?? 1;
  const taken = new Set<number>();
  const days = fresh.map((d) => {
    const prev = stored?.days.find((s) => !taken.has(s.n) && s.roundIds.some((id) => d.roundIds.includes(id)));
    const n = prev ? prev.n : next++;
    taken.add(n);
    return { n, ...d };
  });
  return { tournamentId: t.id, nextNumber: next, days };
}
