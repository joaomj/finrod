import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { ChatGPT } from "../../server/chatgpt.js";
import { matchOf, Search } from "../../server/search.js";
import { loadStream, readJsonl, refsOf, writeAtomic, type Probe, type Ref } from "./data.js";
import type { RunEvent } from "./metrics.js";

/** How deep each query is searched to find where its cited message ranks. */
const DEPTH = 200;
/** The tool's default and most results, so a rank within it means the model saw the message. */
const SHOWN = 10;
const MAX_TEXT_CHARS = 600;
const PORTUGUESE = /\b(você|voce|não|nao|que|pra|para|uma|meu|minha|como|lembra|qual|tô|isso|sobre|com|é|eu|dele|dela)\b|[ãõçáéíóúâêô]/giu;
const language = (text: string) => ((text.match(PORTUGUESE) ?? []).length >= 2 ? "pt" : "en");

type Query = { probe: string; kind: Probe["kind"]; query: string; limit: number; gold: Ref[]; recorded: Ref[] };
type Ranked = { merged: number; own: number; matches: boolean };

const bucket = (rank: number) => (rank <= 5 ? "1-5" : rank <= SHOWN ? "6-10" : rank <= 50 ? "11-50" : rank <= DEPTH ? `51-${DEPTH}` : "absent");
const BUCKETS = ["1-5", "6-10", "11-50", `51-${DEPTH}`, "absent"];

/**
 * Where search ranks the cited message, for every query the model wrote in the given runs, with no model call. Each query
 * is searched again on a fresh index of the snapshot, as the `pull` arm builds it, and `misses.jsonl` in the first run
 * folder keeps each query's ranks. The summary separates three failures: the cited message shares no word with the query
 * (`absent` and no match), it matches but ranks too low to be shown, and it ranks low only because the two indexes
 * (the stream and the import) are merged by scores that come from different collections.
 */
export async function misses(profile: string, snapshot: string, golden: string, runs: string[]) {
  const probes = new Map((await readJsonl<Probe>(golden)).map((probe) => [probe.id, probe]));
  const queries = new Map<string, Query>();
  for (const run of runs)
    for (const event of await readJsonl<RunEvent>(join(run, "events.jsonl")))
      for (const step of event.steps)
        for (const call of step.calls) {
          if (call.name !== "search" || !call.refs) continue;
          const { query, limit } = call.args as { query: string; limit?: number };
          queries.set(`${event.probe}\n${query}\n${limit ?? SHOWN}`, { probe: event.probe, kind: event.kind, query, limit: limit ?? SHOWN, gold: event.gold, recorded: call.refs });
        }

  const work = await mkdtemp(join(tmpdir(), "memory-misses-"));
  try {
    const stream = await loadStream(profile, snapshot);
    const chatgpt = ChatGPT.open(join(profile, "chatgpt", "chatgpt.sqlite"));
    const search = new Search(join(work, "index.sqlite"), { index: async () => new Map(), read: async () => undefined }, async () => stream, chatgpt);
    const rankOf = async (query: string, gold: Ref[]): Promise<Ranked> => {
      const refs = refsOf(await search.find(query, DEPTH));
      const at = refs.findIndex((ref) => gold.includes(ref));
      return { merged: at < 0 ? Infinity : at + 1, ...own(query, gold) };
    };
    await search.find("a", 1);
    const db = new DatabaseSync(join(work, "index.sqlite"), { readOnly: true });
    const current = stream.findLast((message) => message.role === "user")?.id ?? Number.MAX_SAFE_INTEGER;
    /** The cited message's rank in its own index alone, and whether it matches the query at all. */
    const own = (query: string, gold: Ref[]) => {
      const match = matchOf(query);
      let best = Infinity;
      let matches = false;
      for (const ref of gold) {
        const imported = ref.startsWith("#c");
        const id = Number(ref.slice(imported ? 2 : 1));
        const rows = (imported
          ? db.prepare("SELECT id FROM chatgpt WHERE chatgpt MATCH ? ORDER BY bm25(chatgpt)").all(match)
          : db.prepare("SELECT id FROM messages WHERE messages MATCH ? AND id < ? ORDER BY bm25(messages)").all(match, current)) as { id: number }[];
        const at = rows.findIndex((row) => row.id === id);
        if (at >= 0) {
          matches = true;
          best = Math.min(best, at + 1);
        }
      }
      return { own: best, matches };
    };

    const lines: object[] = [];
    let replayed = 0;
    for (const query of queries.values()) {
      const ranked = await rankOf(query.query, query.gold);
      const shown = refsOf(await search.find(query.query, query.limit));
      // The replay must give what the run's search gave, or its ranks describe another search.
      if (shown.join() === query.recorded.join()) replayed++;
      lines.push({ ...query, language: language(query.query), ...ranked });
    }

    // The best case: the fact's own words, and the cited message's own text, as the query.
    const best: object[] = [];
    for (const probe of probes.values()) {
      const source = probe.sources[0]?.text ?? "";
      best.push({ probe: probe.id, kind: probe.kind, fact: await rankOf(probe.fact, probe.gold), source: await rankOf(source, probe.gold), long: probe.sources.some((s) => s.text.length > MAX_TEXT_CHARS), imported: probe.gold.every((ref) => ref.startsWith("#c")) });
    }
    await writeAtomic(join(runs[0]!, "misses.jsonl"), `${[...lines, ...best].map((line) => JSON.stringify(line)).join("\n")}\n`);
    db.close();
    const variants = await oneIndex(work, stream.filter((message) => message.id < current && message.text), chatgpt?.all() ?? [], search, runs);
    return `${report(lines as (Query & Ranked & { language: string })[], best as { kind: string; fact: Ranked; source: Ranked; long: boolean; imported: boolean }[], replayed, queries.size)}\n\n${variants}`;
  } finally {
    await rm(work, { recursive: true, force: true });
  }
}

/** FTS5 snippet length, in tokens: about a sentence on each side of the matched words. */
const SNIPPET_TOKENS = 32;
const fold = (text: string) => text.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();

/** Whether any word of `query` appears in `text`, as FTS5 would match it: folded, and by prefix for word*. */
function shares(query: string, text: string): boolean {
  const words = new Set(fold(text).match(/[\p{L}\p{N}]+/gu) ?? []);
  return [...fold(query).matchAll(/([\p{L}\p{N}]+)(\*)?/gu)].some(([, word, prefix]) => (prefix ? [...words].some((w) => w.startsWith(word!)) : words.has(word!)));
}

/**
 * The implicit probe runs that searched, replayed with three searches: the one the run used; one index over the whole log,
 * ranked once by BM25, showing 10 results; and the same index showing 50, each as a short passage around the matched words
 * instead of the message's first MAX_TEXT_CHARS characters. A run counts as found when any of its searches shows a cited
 * message. Also reports how often today's display hides the matched words, and how long each result is.
 */
async function oneIndex(work: string, stream: { id: number; text: string }[], imported: { id: number; text: string }[], search: Search, runs: string[]): Promise<string> {
  const db = new DatabaseSync(join(work, "one.sqlite"));
  db.exec(`CREATE VIRTUAL TABLE log USING fts5(text, ref UNINDEXED, tokenize="unicode61 remove_diacritics 2")`);
  const insert = db.prepare("INSERT INTO log (text, ref) VALUES (?, ?)");
  db.exec("BEGIN");
  for (const message of stream) insert.run(message.text, `#${message.id}`);
  for (const message of imported) insert.run(message.text, `#c${message.id}`);
  db.exec("COMMIT");
  const texts = new Map<string, string>([...stream.map((m) => [`#${m.id}`, m.text] as const), ...imported.map((m) => [`#c${m.id}`, m.text] as const)]);
  const select = db.prepare(`SELECT ref, snippet(log, 0, '', '', '…', ${SNIPPET_TOKENS}) AS passage FROM log WHERE log MATCH ? ORDER BY bm25(log) LIMIT 50`);
  const cache = new Map<string, { refs: string[]; chars: number; today: { refs: Ref[]; chars: number } }>();
  const lookup = async (query: string, limit: number) => {
    const key = `${limit}\n${query}`;
    if (!cache.has(key)) {
      const rows = select.all(matchOf(query)) as { ref: string; passage: string }[];
      const today = await search.find(query, limit);
      cache.set(key, { refs: rows.map((row) => row.ref), chars: rows.reduce((sum, row) => sum + row.passage.length + 24, 0), today: { refs: refsOf(today), chars: today.length } });
    }
    return cache.get(key)!;
  };

  const label = (run: string) => run.split("-context")[1] ?? run;
  const out = ["Implicit probe runs that searched, by run and arm: the right message shown by today's search / one index, 10 results / one index, 50 passages"];
  let hidden = 0;
  let shownToday = 0;
  const chars = { today: [] as number[], fifty: [] as number[] };
  for (const run of runs) {
    const events = (await readJsonl<RunEvent>(join(run, "events.jsonl"))).filter((event) => event.kind === "implicit");
    for (const arm of ["push", "pull"]) {
      let searched = 0;
      const found = [0, 0, 0];
      for (const event of events.filter((e) => e.arm === arm)) {
        const calls = event.steps.flatMap((step) => step.calls).filter((call) => call.name === "search" && call.refs);
        if (!calls.length) continue;
        searched++;
        const hits = [false, false, false];
        for (const call of calls) {
          const { query, limit } = call.args as { query: string; limit?: number };
          const result = await lookup(query, limit ?? SHOWN);
          const gold = (refs: readonly string[]) => refs.find((ref) => event.gold.includes(ref as Ref));
          const goldToday = gold(result.today.refs);
          if (goldToday) {
            hits[0] = true;
            shownToday++;
            if (!shares(query, texts.get(goldToday)!.slice(0, MAX_TEXT_CHARS))) hidden++;
          }
          if (gold(result.refs.slice(0, SHOWN))) hits[1] = true;
          if (gold(result.refs)) hits[2] = true;
          chars.today.push(result.today.chars);
          chars.fifty.push(result.chars);
        }
        hits.forEach((hit, n) => (found[n]! += hit ? 1 : 0));
      }
      if (searched) out.push(`  ${label(run)} ${arm}: ${searched} runs searched; found ${found.map((n) => `${n} (${(n / searched).toFixed(2)})`).join(" / ")}`);
    }
  }
  const mean = (values: number[]) => Math.round(values.reduce((a, b) => a + b, 0) / Math.max(values.length, 1));
  out.push(`Today's display hid the matched words, by showing only the first ${MAX_TEXT_CHARS} characters, in ${hidden} of the ${shownToday} searches that showed a right message.`);
  out.push(`Mean characters per search result: today ${mean(chars.today)}; one index, 50 passages ${mean(chars.fifty)}.`);
  db.close();
  return out.join("\n");
}

function report(lines: (Query & Ranked & { language: string })[], best: { kind: string; fact: Ranked; source: Ranked; long: boolean; imported: boolean }[], replayed: number, total: number): string {
  const out = [`Queries: ${total} distinct; the replay gave the run's own results for ${replayed}.`, ""];
  const table = (title: string, rows: { merged: number; own: number; matches: boolean }[]) => {
    const count = (pick: (row: (typeof rows)[number]) => number) => BUCKETS.map((name) => rows.filter((row) => bucket(pick(row)) === name).length);
    out.push(`${title} (${rows.length})`);
    out.push(`  rank merged:     ${BUCKETS.map((name, n) => `${name} ${count((row) => row.merged)[n]}`).join(", ")}`);
    out.push(`  rank own index:  ${BUCKETS.map((name, n) => `${name} ${count((row) => row.own)[n]}`).join(", ")}`);
    out.push(`  shares no word with the query: ${rows.filter((row) => !row.matches).length}`);
  };
  for (const kind of ["explicit", "implicit"])
    for (const lang of ["pt", "en"]) {
      const rows = lines.filter((line) => line.kind === kind && line.language === lang);
      if (rows.length) table(`Model queries, ${kind}, query in ${lang}`, rows);
    }
  out.push("");
  table("Best case: the fact as the query", best.map((line) => line.fact));
  table("Best case: the cited message's text as the query", best.map((line) => line.source));
  out.push(`Probes whose cited message is longer than ${MAX_TEXT_CHARS} characters, so results show only its start: ${best.filter((line) => line.long).length} of ${best.length}`);
  out.push(`Probes whose cited messages are all in the import: ${best.filter((line) => line.imported).length} of ${best.length}`);
  return out.join("\n");
}
