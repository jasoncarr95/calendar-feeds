/**
 * Chess tournaments, one file each under data/chess/tournaments/<id>.json.
 *
 * A tournament file is written by the monthly suggestion run (a pull request, or straight to main for
 * championship-cycle events) or by hand. Until its rounds have times it shows as one all-day entry
 * across its dates.
 */
import { readdir } from "node:fs/promises";
import { join } from "node:path";
import type { CalEvent } from "../ics";
import type { DaysFile } from "./lichess";

export interface Tournament {
  /** Never changes once published; also the file name (`<id>.json`) and the all-day entry's UID stem */
  id: string;
  name: string;
  /** "cycle": World Championship cycle, added without asking. "approved": Jason merged its pull request. */
  kind: "cycle" | "approved";
  /** YYYY-MM-DD, first and last playing day (inclusive), local to `timezone` */
  startDate: string;
  endDate: string;
  /** IANA zone of the venue: playing days are grouped in it */
  timezone: string;
  city: string;
  venue?: string;
  /** The official page */
  url: string;
  /** Pages read to find the dates */
  sources: string[];
  /** How to find its broadcasts on Lichess: a phrase in the broadcast's name, and the one section to take */
  lichess?: { search: string; section?: string };
  notes?: string;
}

export const TOURNAMENTS_DIR = join("chess", "tournaments");
/** Written by the Lichess check, one file per tournament: the last good playing days */
export const DAYS_DIR = join("chess", "days");

const ID_RE = /^[a-z0-9]+(-[a-z0-9]+)*$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function isRealDate(d: unknown): d is string {
  if (typeof d !== "string" || !DATE_RE.test(d)) return false;
  const t = new Date(`${d}T00:00:00Z`);
  return !Number.isNaN(t.getTime()) && t.toISOString().slice(0, 10) === d;
}

function isTimeZone(tz: unknown): boolean {
  if (typeof tz !== "string" || !tz) return false;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

const nonEmpty = (s: unknown): s is string => typeof s === "string" && s.trim() !== "";

/** Problems with one tournament file, each a short sentence; empty when it is fine. */
export function tournamentProblems(t: Tournament, fileName: string): string[] {
  const p: string[] = [];
  if (!nonEmpty(t.id) || !ID_RE.test(t.id)) p.push(`id "${t.id}" must be lowercase words joined by hyphens`);
  else if (fileName !== `${t.id}.json`) p.push(`file name must be ${t.id}.json`);
  if (!nonEmpty(t.name)) p.push("name is required");
  if (t.kind !== "cycle" && t.kind !== "approved") p.push(`kind "${t.kind}" must be "cycle" or "approved"`);
  const startOk = isRealDate(t.startDate);
  if (!startOk) p.push(`startDate "${t.startDate}" is not a real YYYY-MM-DD date`);
  if (!isRealDate(t.endDate)) p.push(`endDate "${t.endDate}" is not a real YYYY-MM-DD date`);
  else if (startOk && t.endDate < t.startDate) p.push(`endDate ${t.endDate} is before startDate ${t.startDate}`);
  if (!isTimeZone(t.timezone)) p.push(`unknown timezone "${t.timezone}"`);
  if (!nonEmpty(t.city)) p.push("city is required");
  if (!nonEmpty(t.url) || !t.url.startsWith("https://")) p.push("url must be an https:// link");
  if (!Array.isArray(t.sources) || t.sources.length === 0 || !t.sources.every(nonEmpty))
    p.push("sources must list at least one page");
  if (t.lichess !== undefined && !nonEmpty(t.lichess.search)) p.push("lichess.search is required when lichess is set");
  return p;
}

/** Every tournament file, sorted by id. A missing folder means none. Throws one Error naming every bad file. */
export async function loadTournaments(dataDir: string): Promise<Tournament[]> {
  const dir = join(dataDir, TOURNAMENTS_DIR);
  let names: string[];
  try {
    names = (await readdir(dir)).filter((n) => n.endsWith(".json")).sort();
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw err;
  }
  const out: Tournament[] = [];
  const problems: string[] = [];
  for (const name of names) {
    let t: Tournament;
    try {
      t = (await Bun.file(join(dir, name)).json()) as Tournament;
    } catch (err) {
      problems.push(`${name}: not valid JSON (${(err as Error).message})`);
      continue;
    }
    const p = tournamentProblems(t, name);
    if (p.length) problems.push(...p.map((m) => `${name}: ${m}`));
    else out.push(t);
  }
  if (problems.length) throw new Error(`Invalid tournament files:\n${problems.join("\n")}`);
  return out;
}

/** A tournament's stored playing days, if the Lichess check has found any. */
export async function loadDays(dataDir: string, id: string): Promise<DaysFile | undefined> {
  const f = Bun.file(join(dataDir, DAYS_DIR, `${id}.json`));
  return (await f.exists()) ? ((await f.json()) as DaysFile) : undefined;
}

/**
 * The calendar entries for one tournament: one timed entry per playing day once the Lichess check has
 * found them, otherwise one all-day entry across its dates.
 */
export function tournamentEvents(t: Tournament, days?: DaysFile): CalEvent[] {
  if (days?.days.length) {
    return days.days.map((d) => ({
      id: `${t.id}-day-${String(d.n).padStart(2, "0")}`,
      name: `${t.name} — ${d.label}`,
      date: d.date,
      startTime: d.startTime,
      timezone: t.timezone,
      durationMinutes: 15,
      alertMinutesBefore: 15,
      ...(d.tentative ? { tentative: true } : {}),
      venue: t.venue,
      city: t.city,
      url: t.url,
      notes: [
        t.notes,
        `${d.label}. This short entry marks the first game's start (rounded down to the half hour); play lasts much longer.`,
        `Official site: ${t.url}`,
      ]
        .filter(Boolean)
        .join("\n"),
    }));
  }
  return [
    {
      id: t.id,
      name: t.name,
      date: t.startDate,
      ...(t.endDate !== t.startDate ? { endDate: t.endDate } : {}),
      venue: t.venue,
      city: t.city,
      url: t.url,
      notes: [t.notes, "Game times are added when the organisers publish the rounds.", `Official site: ${t.url}`]
        .filter(Boolean)
        .join("\n"),
    },
  ];
}
