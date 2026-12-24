import { expect, test } from "bun:test";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkChess, checkTournament, lichessClient, type LichessClient } from "./check";
import fx from "./fixtures/lichess.json";
import { localHalfHour, matchBroadcasts, numberDays, playingDays, type LichessBroadcast, type LichessTour } from "./lichess";
import { tournamentEvents, type Tournament } from "./tournaments";
import { buildCalendar } from "../ics";
import { FEEDS } from "../feeds";

const search = fx.search as Record<string, { currentPageResults: { tour: LichessTour }[] }>;
const broadcasts = fx.broadcast as Record<string, LichessBroadcast>;

/** Answers from the captured responses; counts requests */
function fixtureClient(): LichessClient & { calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    async search(q) {
      calls.push(`search ${q}`);
      return search[q]?.currentPageResults.map((r) => r.tour) ?? [];
    },
    async broadcast(id) {
      calls.push(`broadcast ${id}`);
      const b = broadcasts[id];
      if (!b) throw new Error(`Lichess /api/broadcast/${id}: HTTP 404`);
      return b;
    },
  };
}

const tourney = (over: Partial<Tournament> & Pick<Tournament, "id" | "startDate" | "endDate" | "timezone">, phrase: string, section?: string): Tournament => ({
  name: over.id,
  kind: "approved",
  city: "Somewhere",
  url: "https://example.org/",
  sources: ["https://example.org/"],
  lichess: { search: phrase, ...(section ? { section } : {}) },
  ...over,
});

const tata = tourney({ id: "tata-steel-masters-2026", startDate: "2026-01-17", endDate: "2026-02-01", timezone: "Europe/Amsterdam" }, "Tata Steel Chess 2026", "Masters");
const norway = tourney({ id: "norway-chess-2026", startDate: "2026-05-25", endDate: "2026-06-05", timezone: "Europe/Oslo" }, "Norway Chess 2026");
const london = tourney({ id: "london-chess-classic-2026", startDate: "2026-11-25", endDate: "2026-12-04", timezone: "Europe/London" }, "London Chess Classic 2026", "Masters");
const rapidBlitz = tourney({ id: "world-rapid-blitz-2025", startDate: "2025-12-26", endDate: "2025-12-30", timezone: "Asia/Qatar" }, "FIDE World Rapid & Blitz Championships 2025");
const candidates = tourney({ id: "candidates-2026", startDate: "2026-03-29", endDate: "2026-04-16", timezone: "Asia/Nicosia" }, "FIDE Candidates 2026");
const wcc = tourney({ id: "wcc-2026", startDate: "2026-11-24", endDate: "2026-12-12", timezone: "Europe/Zurich" }, "FIDE World Chess Championship 2026");

const tours = (t: Tournament) => search[t.lichess!.search].currentPageResults.map((r) => r.tour);
const names = (t: Tournament) => matchBroadcasts(t, tours(t)).map((b) => b.name);
const days = (t: Tournament) => playingDays(t, matchBroadcasts(t, tours(t)).map((b) => broadcasts[b.id]));

test("matching takes the main section and leaves out Women, Challengers, Amateurs and lower boards", () => {
  expect(names({ ...tata, lichess: { search: "Tata Steel Chess 2026" } })).toEqual(["Tata Steel Chess 2026 | Masters"]);
  expect(names(norway)).toEqual(["Norway Chess 2026 | Open"]); // not Women, not the level-3 "Norway Chess Open 2026 JUNE"
  expect(names(candidates)).toEqual(["FIDE Candidates 2026: Open"]); // not the German "Candidates" sections
  expect(names(rapidBlitz).sort()).toEqual([
    "FIDE World Rapid & Blitz Championships 2025 | Blitz Open 1-30",
    "FIDE World Rapid & Blitz Championships 2025 | Blitz Open Knockout",
    "FIDE World Rapid & Blitz Championships 2025 | Rapid Open 1-30",
  ]); // not the Team Championships (June), not 31+, not Women
  expect(names(london)).toEqual(["London Chess Classic 2026: Masters"]);
});

test("a broadcast from another year does not match", () => {
  expect(names({ ...norway, startDate: "2027-05-25", endDate: "2027-06-05" })).toEqual([]);
});

test("World Championship 2026 days and times equal the hand-entered file", () => {
  const d = days(wcc);
  expect(d.length).toBe(14);
  expect(d.every((x) => x.startTime === "15:00")).toBe(true);
  expect(d.map((x) => x.date)).toContain("2026-12-11");
});

test("Candidates 2026: Lichess's 15:45 rounds down to 15:30 (the official start)", () => {
  const d = days(candidates);
  expect(d.length).toBe(14);
  expect(new Set(d.map((x) => x.startTime))).toEqual(new Set(["15:30"]));
});

test("Norway Chess: one entry per day, labelled by round, Armageddon folded in", () => {
  const d = days(norway);
  expect(d.length).toBe(10);
  expect(d[0]).toMatchObject({ date: "2026-05-25", startTime: "17:00", label: "Round 1" });
  expect(d[0].roundIds.length).toBe(2);
});

test("World Rapid & Blitz: five days; the knockout after the Swiss is not a clash; rough knockout times are ignored", () => {
  const d = days(rapidBlitz);
  expect(d.map((x) => x.date)).toEqual(["2025-12-26", "2025-12-27", "2025-12-28", "2025-12-29", "2025-12-30"]);
  expect(d[0].label).toBe("Round 1 to Round 5");
  const last = d.at(-1)!;
  expect(last.label).toBe("Round 14 to Finals");
  expect(last.roundIds).not.toContain("s9kAeQhX"); // startsAfterPrevious
});

test("London 2026: the Swiss running beside the Masters at other times fails instead of guessing", () => {
  expect(() => playingDays(london, [broadcasts.wCiCBmw1, broadcasts["2E2GEqyC"]])).toThrow(/2026-11-28: .*Swiss.* starts at 10:00 but another matched broadcast at 16:00/);
});

test("a day of tie-breaks only is tentative", () => {
  const b: LichessBroadcast = {
    tour: { id: "x", name: "x", tier: 5 },
    rounds: [
      { id: "r1", name: "Game 14", startsAt: Date.parse("2026-12-11T14:00:00Z") },
      { id: "tb", name: "Tie-breaks", startsAt: Date.parse("2026-12-12T09:00:00Z") },
    ],
  };
  expect(playingDays(wcc, [b]).map((x) => x.tentative ?? false)).toEqual([false, true]);
});

test("times round down to the half hour in the tournament's own zone", () => {
  expect(localHalfHour(Date.parse("2026-04-01T12:45:00Z"), "Asia/Nicosia")).toBe("15:30");
  expect(localHalfHour(Date.parse("2026-04-01T12:29:00Z"), "Asia/Nicosia")).toBe("15:00");
  expect(localHalfHour(Date.parse("2026-01-17T14:00:00Z"), "Europe/Amsterdam")).toBe("15:00");
});

test("day numbers stick to their rounds: a moved day keeps its number, a new day gets the next, none is reused", () => {
  const first = numberDays(tata, days(tata));
  expect(first.days.map((d) => d.n)).toEqual([...Array(13)].map((_, i) => i + 1));
  expect(first.nextNumber).toBe(14);

  // Round 6 moves a day later; a rest day becomes an extra round; round 13 is cancelled
  const fresh = days(tata).filter((d) => !d.roundIds.includes("yuTondoz"));
  const r6 = fresh.find((d) => d.roundIds.includes("9nR8UQz9"))!;
  r6.date = "2026-01-22";
  fresh.push({ date: "2026-01-26", startTime: "14:00", label: "Round 8b", roundIds: ["new1"] });
  const second = numberDays(tata, fresh, first);
  expect(second.days.find((d) => d.roundIds.includes("9nR8UQz9"))!.n).toBe(6);
  expect(second.days.find((d) => d.roundIds.includes("new1"))!.n).toBe(14);
  expect(second.nextNumber).toBe(15);
  expect(second.days.some((d) => d.n === 13)).toBe(false);

  // Round 13 comes back as a new round: it must not take number 13 again
  const third = numberDays(tata, [...fresh, { date: "2026-02-01", startTime: "12:00", label: "Round 13", roundIds: ["again"] }], second);
  expect(third.days.find((d) => d.roundIds.includes("again"))!.n).toBe(15);
});

test("day entries replace the all-day entry, with stable ids and the 15-minute alert", () => {
  const numbered = numberDays(tata, days(tata));
  const evs = tournamentEvents(tata, numbered);
  expect(evs.length).toBe(13);
  expect(evs[0]).toMatchObject({ id: "tata-steel-masters-2026-day-01", name: "tata-steel-masters-2026 — Round 1", startTime: "15:30", timezone: "Europe/Amsterdam", alertMinutesBefore: 15 });
  const chess = FEEDS.find((f) => f.slug === "chess-tournaments")!;
  const ics = buildCalendar(evs, chess.meta, new Date("2026-12-10T00:00:00Z"));
  expect(ics).toContain("DTSTART:20260117T143000Z");
  expect(ics.match(/TRIGGER:-PT15M/g)?.length).toBe(13);
  expect(ics).not.toContain("VALUE=DATE");
});

test("check: no match before the start is fine; on or after it, it fails", async () => {
  const later = { ...norway, lichess: { search: "Norway Chess 2027" } };
  const before = await checkTournament(later, fixtureClient(), new Date("2026-05-24T12:00:00Z"));
  expect(before.outcome.status).toBe("waiting");
  const after = await checkTournament(later, fixtureClient(), new Date("2026-05-25T12:00:00Z"));
  expect(after.outcome).toMatchObject({ status: "failed", problem: expect.stringContaining("no Lichess broadcast matches") });
});

test("check: an ended tournament (three days on) and one without a lichess block are skipped", async () => {
  const client = fixtureClient();
  expect((await checkTournament(tata, client, new Date("2026-02-05T12:00:00Z"))).outcome.status).toBe("skipped");
  expect((await checkTournament({ ...tata, lichess: undefined }, client, new Date("2026-01-20T12:00:00Z"))).outcome.status).toBe("skipped");
  expect(client.calls).toEqual([]);
});

test("check: finding nothing for a tournament that has stored days fails, before the start too, and keeps them", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "calendar-feeds-check-"));
  await Bun.write(join(dataDir, "chess", "tournaments", `${tata.id}.json`), JSON.stringify(tata));
  const now = new Date("2026-01-10T12:00:00Z");
  await checkChess({ dataDir, client: fixtureClient(), now });
  const file = join(dataDir, "chess", "days", `${tata.id}.json`);
  const written = await Bun.file(file).text();

  const empty: LichessClient = { search: async () => [], broadcast: async () => { throw new Error("unused"); } };
  const [outcome] = await checkChess({ dataDir, client: empty, now });
  expect(outcome).toEqual({
    id: tata.id,
    status: "failed",
    problem: '13 days are stored, but no Lichess broadcast matches "Tata Steel Chess 2026" (0 search results)',
  });
  expect(await Bun.file(file).text()).toBe(written);
});

test("check: a tournament more than three weeks away is skipped without a request", async () => {
  const client = fixtureClient(); // tata starts 2026-01-17
  expect((await checkTournament(tata, client, new Date("2025-12-26T12:00:00Z"))).outcome).toMatchObject({ status: "skipped", why: "more than 21 days away" });
  expect(client.calls).toEqual([]);
  expect((await checkTournament(tata, client, new Date("2025-12-27T12:00:00Z"))).outcome.status).toBe("updated");
  // 23:30 UTC on the 26th is already the 27th in Amsterdam
  expect((await checkTournament(tata, client, new Date("2025-12-26T23:30:00Z"))).outcome.status).toBe("updated");
});

test("check: the nearest tournament goes first, whatever its file name", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "calendar-feeds-check-"));
  const later = { ...tata, id: "a-later", startDate: "2026-01-18" };
  const sooner = { ...tata, id: "z-sooner", startDate: "2026-01-17" };
  for (const t of [later, sooner]) await Bun.write(join(dataDir, "chess", "tournaments", `${t.id}.json`), JSON.stringify(t));
  const outcomes = await checkChess({ dataDir, client: fixtureClient(), now: new Date("2026-01-10T12:00:00Z") });
  expect(outcomes.map((o) => o.id)).toEqual(["z-sooner", "a-later"]);
});

/** A client over canned HTTP statuses (the last one repeats); `sleeps` records every wait. */
function cannedClient(...statuses: number[]) {
  const sleeps: number[] = [];
  let requests = 0;
  const client = lichessClient({
    pauseMs: 1000,
    sleep: async (ms) => void sleeps.push(ms),
    fetch: async () => {
      const status = statuses[Math.min(requests++, statuses.length - 1)];
      return Response.json(status === 200 ? { tour: { id: "x", name: "X" }, rounds: [] } : {}, { status });
    },
  });
  return { client, sleeps, requests: () => requests };
}

test("client: HTTP 429 waits a full minute and tries again", async () => {
  const c = cannedClient(429, 429, 200);
  expect((await c.client.broadcast("x")).tour.id).toBe("x");
  expect(c.sleeps).toEqual([1000, 60_000, 60_000]);
});

test("client: gives up on a request after two retries, and on waiting after six in a run", async () => {
  const c = cannedClient(429);
  for (const requests of [3, 6, 9, 10, 11]) {
    await expect(c.client.broadcast("x")).rejects.toThrow("Lichess /api/broadcast/x: HTTP 429");
    expect(c.requests()).toBe(requests);
  }
  expect(c.sleeps.filter((ms) => ms === 60_000).length).toBe(6);
});

test("client: another error is not retried", async () => {
  const c = cannedClient(503);
  await expect(c.client.broadcast("x")).rejects.toThrow("HTTP 503");
  expect(c.requests()).toBe(1);
});

test("check: writes the days file, then leaves it alone when nothing changed; a failure keeps the last good file", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "calendar-feeds-check-"));
  await Bun.write(join(dataDir, "chess", "tournaments", `${tata.id}.json`), JSON.stringify(tata));
  const now = new Date("2026-01-10T12:00:00Z");

  expect(await checkChess({ dataDir, client: fixtureClient(), now })).toEqual([{ id: tata.id, status: "updated", days: 13 }]);
  const file = join(dataDir, "chess", "days", `${tata.id}.json`);
  const written = await Bun.file(file).text();
  expect(await checkChess({ dataDir, client: fixtureClient(), now })).toEqual([{ id: tata.id, status: "unchanged", days: 13 }]);

  const down: LichessClient = { search: async () => { throw new Error("Lichess /api/broadcast/search: HTTP 503"); }, broadcast: async () => { throw new Error("unused"); } };
  const [failed] = await checkChess({ dataDir, client: down, now });
  expect(failed).toMatchObject({ status: "failed", problem: expect.stringContaining("HTTP 503") });
  expect(await Bun.file(file).text()).toBe(written);
});
