import { expect, test } from "bun:test";
import { mkdir, mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildSite } from "../build";
import { FEEDS, loadEvents } from "../feeds";
import { buildCalendar } from "../ics";
import { loadTournaments, tournamentEvents, tournamentProblems, type Tournament } from "./tournaments";

const chess = FEEDS.find((f) => f.slug === "chess-tournaments")!;

const tata: Tournament = {
  id: "tata-steel-masters-2027",
  name: "Tata Steel Masters 2027",
  kind: "approved",
  startDate: "2027-01-16",
  endDate: "2027-01-31",
  timezone: "Europe/Amsterdam",
  city: "Wijk aan Zee, Netherlands",
  url: "https://tatasteelchess.com/",
  sources: ["https://tatasteelchess.com/"],
  lichess: { search: "Tata Steel Chess 2027", section: "Masters" },
};

/** A data dir with the real hand-entered chess events and the given tournament files. */
async function dataDirWith(files: Record<string, unknown>): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "calendar-feeds-tournaments-"));
  await Bun.write(join(dir, "chess", "events.json"), JSON.stringify({ events: await loadEvents({ ...chess, tournaments: false }) }));
  for (const [name, body] of Object.entries(files))
    await Bun.write(join(dir, "chess", "tournaments", name), typeof body === "string" ? body : JSON.stringify(body));
  return dir;
}

test("a tournament shows as one all-day entry across its dates", () => {
  const [ev] = tournamentEvents(tata);
  const ics = buildCalendar([ev], chess.meta, new Date("2026-12-10T00:00:00Z"));
  expect(ics).toContain("UID:tata-steel-masters-2027@");
  expect(ics).toContain("DTSTART;VALUE=DATE:20270116\r\nDTEND;VALUE=DATE:20270201");
  expect(ics).not.toContain("VALARM");
});

test("a one-day tournament has no endDate", () => {
  const [ev] = tournamentEvents({ ...tata, endDate: tata.startDate });
  expect(ev.endDate).toBeUndefined();
});

test("the chess feed adds tournament entries after the hand-entered ones", async () => {
  const dir = await dataDirWith({ "tata-steel-masters-2027.json": tata });
  const handEntered = await loadEvents({ ...chess, tournaments: false }, dir);
  const all = await loadEvents(chess, dir);
  expect(all.length).toBe(handEntered.length + 1);
  expect(all.at(-1)!.id).toBe("tata-steel-masters-2027");
});

test("no tournaments folder means no tournaments", async () => {
  const dir = await mkdtemp(join(tmpdir(), "calendar-feeds-empty-"));
  expect(await loadTournaments(dir)).toEqual([]);
});

test("the file name must match the id", () => {
  expect(tournamentProblems(tata, "tata.json")).toEqual(["file name must be tata-steel-masters-2027.json"]);
  expect(tournamentProblems(tata, "tata-steel-masters-2027.json")).toEqual([]);
});

test("a bad file fails the load and names every problem", async () => {
  const bad = { ...tata, id: "norway-chess-2027", kind: "maybe", startDate: "2027-02-30", timezone: "Mars/Olympus", sources: [] };
  const dir = await dataDirWith({ "norway-chess-2027.json": bad, "broken.json": "{" });
  const err = await loadTournaments(dir).then(
    () => null,
    (e: Error) => e.message,
  );
  expect(err).toContain("broken.json: not valid JSON");
  expect(err).toContain('norway-chess-2027.json: kind "maybe"');
  expect(err).toContain('startDate "2027-02-30" is not a real');
  expect(err).toContain('unknown timezone "Mars/Olympus"');
  expect(err).toContain("sources must list at least one page");
});

test("a tournament id that clashes with a hand-entered id fails the build", async () => {
  const dir = await dataDirWith({ "fide-world-championship-2026-game-01.json": { ...tata, id: "fide-world-championship-2026-game-01" } });
  await mkdir(join(dir, "wwe"), { recursive: true });
  await Bun.write(join(dir, "wwe", "events.json"), JSON.stringify({ events: [{ id: "x", name: "x", date: "2026-12-01" }] }));
  const outDir = await mkdtemp(join(tmpdir(), "calendar-feeds-dist-"));
  const changedAt = async () => new Date("2026-12-01T00:00:00Z");
  await expect(buildSite({ outDir, dataDir: dir, changedAt })).rejects.toThrow("fide-world-championship-2026-game-01: duplicate id");
});

test("the chess feed's change date is the later of events.json and the tournaments folder", async () => {
  const dir = await dataDirWith({ "tata-steel-masters-2027.json": tata });
  await mkdir(join(dir, "wwe"), { recursive: true });
  await Bun.write(join(dir, "wwe", "events.json"), JSON.stringify({ events: [{ id: "x", name: "x", date: "2026-12-01" }] }));
  const outDir = await mkdtemp(join(tmpdir(), "calendar-feeds-dist-"));
  const changedAt = async (p: string) => new Date(p.endsWith("tournaments") ? "2026-12-05T00:00:00Z" : "2026-12-01T00:00:00Z");
  const [, chessStatus] = await buildSite({ outDir, dataDir: dir, changedAt });
  expect(chessStatus.changedAt).toBe("2026-12-05T00:00:00.000Z");
});
