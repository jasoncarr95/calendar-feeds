import { expect, test } from "bun:test";
import { envValue, proposalProblems, proposals, repoSlug, type PullSummary } from "./propose";
import type { Tournament } from "./tournaments";

const pr = (ref: string, state: "open" | "closed", merged: boolean, n: number): PullSummary => ({
  head: { ref },
  state,
  merged_at: merged ? "2027-01-02T00:00:00Z" : null,
  html_url: `https://github.com/o/r/pull/${n}`,
});

test("pull requests become open, merged or declined by tournament id; other branches are ignored", () => {
  expect(
    proposals([pr("chess/norway-chess-2027", "closed", false, 1), pr("chess/tata-steel-masters-2027", "open", false, 2), pr("chess/grenke-2027", "closed", true, 3), pr("claude/x", "open", false, 4)]),
  ).toEqual({
    "norway-chess-2027": { state: "declined", url: "https://github.com/o/r/pull/1" },
    "tata-steel-masters-2027": { state: "open", url: "https://github.com/o/r/pull/2" },
    "grenke-2027": { state: "merged", url: "https://github.com/o/r/pull/3" },
  });
});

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
};
const none = { onMain: [], proposals: {} };

test("a declined event is never proposed again; nor one on main, in events.json, or already over", () => {
  expect(proposalProblems(tata, "2026-12-10", [], none)).toEqual([]);
  expect(proposalProblems(tata, "2026-12-10", [], { onMain: [], proposals: { [tata.id]: { state: "declined", url: "u" } } })).toEqual([
    "it was already proposed (declined: u)",
  ]);
  expect(proposalProblems(tata, "2026-12-10", [], { onMain: [tata.id], proposals: {} })).toEqual(["it is already on main"]);
  expect(proposalProblems(tata, "2026-12-10", [tata.id], none)).toEqual(["its id is already used in data/chess/events.json"]);
  expect(proposalProblems(tata, "2027-02-01", [], none)).toEqual(["it ended on 2027-01-31"]);
});

test("the repo slug comes from either kind of origin URL", () => {
  expect(repoSlug("git@github.com:jasoncarr95/calendar-feeds.git")).toBe("jasoncarr95/calendar-feeds");
  expect(repoSlug("https://github.com/jasoncarr95/calendar-feeds")).toBe("jasoncarr95/calendar-feeds");
});

test("env files: the first file with the key wins; quotes are dropped", () => {
  expect(envValue(['# c\nNTFY_SERVER="https://n.example"\n', "NTFY_TOPIC=abc\nNTFY_SERVER=x"], "NTFY_TOPIC")).toBe("abc");
  expect(envValue(['NTFY_SERVER="https://n.example"\n', "NTFY_SERVER=x"], "NTFY_SERVER")).toBe("https://n.example");
  expect(envValue([""], "NTFY_TOPIC")).toBeUndefined();
});
