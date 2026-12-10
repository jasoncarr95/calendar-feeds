/**
 * The monthly suggestion run's only way to change the repo. It can add one tournament file and nothing
 * else, and it never merges.
 *
 *   bun run propose-chess known                    JSON: tournament ids already on main, and every
 *                                                  chess/<id> pull request with its state (open, merged,
 *                                                  closed = declined, never propose again)
 *   bun run propose-chess add <file.json> --body <pr.md>
 *                                                  an approved-kind event: opens a pull request from
 *                                                  branch chess/<id>; prints its URL
 *   bun run propose-chess add <file.json> --cycle  a championship-cycle event: commits it straight to main
 *   bun run propose-chess notify <message>         one ntfy push (topic: NTFY_TOPIC in
 *                                                  ~/.config/calendar-feeds.env, else ~/.config/usage-watch.env;
 *                                                  NTFY_SERVER overrides https://ntfy.sh). The topic is
 *                                                  public: send only what the pull request shows.
 *
 * Runs on Jason's Mac (needs git, gh and network). Works in a temporary worktree of origin/main, so the
 * checkout it is run from is never touched.
 */
import { mkdtemp, rm } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { DEFAULT_DATA_DIR } from "../feeds";
import { TOURNAMENTS_DIR, tournamentProblems, type Tournament } from "./tournaments";

const REPO_ROOT = resolve(DEFAULT_DATA_DIR, "..");

async function run(cmd: string[], cwd = REPO_ROOT): Promise<string> {
  const p = Bun.spawn(cmd, { cwd, stdout: "pipe", stderr: "pipe" });
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  if (code !== 0) throw new Error(`${cmd.join(" ")} failed (${code}): ${err.trim() || out.trim()}`);
  return out.trim();
}

/** "owner/name" from origin's URL */
export function repoSlug(url: string): string {
  const m = url.match(/github\.com[:/](.+?\/.+?)(\.git)?$/);
  if (!m) throw new Error(`origin is not a GitHub repo: ${url}`);
  return m[1];
}

export interface PullSummary {
  head: { ref: string };
  state: "open" | "closed";
  merged_at: string | null;
  html_url: string;
}

export type ProposalState = "open" | "merged" | "declined";

/** chess/<id> pull requests by tournament id. A later pull request for the same id wins. */
export function proposals(pulls: PullSummary[]): Record<string, { state: ProposalState; url: string }> {
  const out: Record<string, { state: ProposalState; url: string }> = {};
  for (const p of pulls) {
    const m = p.head.ref.match(/^chess\/(.+)$/);
    if (!m) continue;
    const state: ProposalState = p.state === "open" ? "open" : p.merged_at ? "merged" : "declined";
    out[m[1]] = { state, url: p.html_url };
  }
  return out;
}

async function known() {
  await run(["git", "fetch", "--quiet", "origin", "main"]);
  const files = await run(["git", "ls-tree", "--name-only", "origin/main", `data/${TOURNAMENTS_DIR}/`]).catch(() => "");
  const onMain = files.split("\n").filter(Boolean).map((f) => basename(f, ".json"));
  const slug = repoSlug(await run(["git", "remote", "get-url", "origin"]));
  const pulls: PullSummary[] = [];
  for (let page = 1; page <= 10; page++) {
    const batch = JSON.parse(await run(["gh", "api", `repos/${slug}/pulls?state=all&per_page=100&page=${page}`])) as PullSummary[];
    pulls.push(...batch);
    if (batch.length < 100) break;
  }
  pulls.reverse(); // oldest first, so the newest pull request per id wins
  return { onMain, proposals: proposals(pulls) };
}

/** Problems that stop a proposal, beyond the file's own shape. */
export function proposalProblems(t: Tournament, today: string, handIds: string[], k: Awaited<ReturnType<typeof known>>): string[] {
  const p = tournamentProblems(t, `${t.id}.json`);
  if (t.endDate < today) p.push(`it ended on ${t.endDate}`);
  if (handIds.includes(t.id)) p.push("its id is already used in data/chess/events.json");
  if (k.onMain.includes(t.id)) p.push("it is already on main");
  const prior = k.proposals[t.id];
  if (prior) p.push(`it was already proposed (${prior.state}: ${prior.url})`);
  return p;
}

async function add(file: string, cycle: boolean, bodyFile?: string) {
  const t = (await Bun.file(file).json()) as Tournament;
  if (cycle !== (t.kind === "cycle")) throw new Error(`kind is "${t.kind}": use --cycle exactly for "cycle" events`);
  if (!cycle && !bodyFile) throw new Error("--body <pr.md> is required for a pull request");
  const k = await known();
  const handIds = ((await Bun.file(join(DEFAULT_DATA_DIR, "chess", "events.json")).json()) as { events: { id: string }[] }).events.map((e) => e.id);
  const problems = proposalProblems(t, new Date().toISOString().slice(0, 10), handIds, k);
  if (problems.length) throw new Error(`Not proposing ${t.id}:\n- ${problems.join("\n- ")}`);

  const slug = repoSlug(await run(["git", "remote", "get-url", "origin"]));
  const wt = await mkdtemp(join(tmpdir(), `calendar-feeds-${t.id}-`));
  await rm(wt, { recursive: true });
  await run(["git", "worktree", "add", "--quiet", "--detach", wt, "origin/main"]);
  try {
    const rel = join("data", TOURNAMENTS_DIR, `${t.id}.json`);
    await Bun.write(join(wt, rel), JSON.stringify(t, null, 2) + "\n");
    await run(["git", "add", rel], wt);
    const verb = cycle ? "add" : "suggest";
    await run(["git", "commit", "--quiet", "-m", `feat(chess): ${verb} ${t.name}`], wt);
    if (cycle) {
      try {
        await run(["git", "push", "--quiet", "origin", "HEAD:main"], wt);
      } catch {
        await run(["git", "pull", "--quiet", "--rebase", "origin", "main"], wt);
        await run(["git", "push", "--quiet", "origin", "HEAD:main"], wt);
      }
      console.log(`Added ${t.id} to main.`);
    } else {
      const branch = `chess/${t.id}`;
      await run(["git", "push", "--quiet", "origin", `HEAD:refs/heads/${branch}`], wt);
      const pr = JSON.parse(
        await run(["gh", "api", `repos/${slug}/pulls`, "-f", `title=Chess: add ${t.name}?`, "-f", `head=${branch}`, "-f", "base=main", "-F", `body=@${resolve(bodyFile!)}`]),
      ) as { html_url: string };
      console.log(pr.html_url);
    }
  } finally {
    await run(["git", "worktree", "remove", "--force", wt]).catch(() => {});
  }
}

/** KEY=value lines; the first file that has the key wins */
export function envValue(texts: string[], key: string): string | undefined {
  for (const text of texts) {
    const m = text.match(new RegExp(`^\\s*${key}\\s*=\\s*"?([^"\\n]+?)"?\\s*$`, "m"));
    if (m) return m[1];
  }
}

async function notify(message: string) {
  const home = process.env.HOME ?? homedir();
  const texts: string[] = [];
  for (const name of ["calendar-feeds.env", "usage-watch.env"]) {
    const f = Bun.file(join(home, ".config", name));
    if (await f.exists()) texts.push(await f.text());
  }
  const topic = envValue(texts, "NTFY_TOPIC");
  if (!topic) throw new Error("no NTFY_TOPIC in ~/.config/calendar-feeds.env or ~/.config/usage-watch.env");
  const server = (envValue(texts, "NTFY_SERVER") ?? "https://ntfy.sh").replace(/\/+$/, "");
  const res = await fetch(`${server}/${topic}`, { method: "POST", body: message, headers: { Title: "Chess calendar" } });
  if (!res.ok) throw new Error(`ntfy answered ${res.status}`);
  console.log("Sent.");
}

if (import.meta.main) {
  const [cmd, ...args] = Bun.argv.slice(2);
  const flag = (name: string) => {
    const i = args.indexOf(name);
    return i >= 0 ? args[i + 1] : undefined;
  };
  try {
    if (cmd === "known") console.log(JSON.stringify(await known(), null, 2));
    else if (cmd === "add" && args[0]) await add(args[0], args.includes("--cycle"), flag("--body"));
    else if (cmd === "notify" && args.length) await notify(args.join(" "));
    else {
      console.log("Usage: bun run propose-chess known | add <file.json> (--cycle | --body <pr.md>) | notify <message>");
      process.exit(cmd === "--help" || cmd === "-h" ? 0 : 2);
    }
  } catch (err) {
    console.error((err as Error).message);
    process.exit(1);
  }
}
