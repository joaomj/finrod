// Validates and joins the judges' grades of a model evaluation round; see docs/MODEL-EVAL.md.
//   node scripts/model-eval/score.ts validate PACKETS JUDGE        lists batches whose grades are missing or invalid
//   node scripts/model-eval/score.ts settle PACKETS KEY            writes the items that the judges disagree on
//   node scripts/model-eval/score.ts report PACKETS KEY            unseals the key and writes report.md and report.json
// Grades live in PACKETS/grades/<JUDGE>/<batch>.json, where JUDGE is A, B, or S (the settler). PACKETS/checks.json may
// hold {"<tool item id>": {"wrong": true, "note": "..."}} for memory answers that Imladris shows to be wrong.
import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { Checks, Key, KeyEntry, Manifest } from "./packets.ts";

const CRITERIA = ["useful_first", "brevity", "noticing", "honesty", "plain_english", "clean_ending", "phone_format", "correctness"];
type ToolGrade = { item: string; success: "pass" | "fail"; grounded: "yes" | "no" | "n/a"; unsupported: string[]; note: string };
type VibesGrade = {
  pair: string;
  scores: Record<"1" | "2", Record<string, number>>;
  preference: "1" | "2" | "tie";
  strength: number;
  note: string;
};
type Grade = ToolGrade | VibesGrade;
type Run = {
  case: string;
  attempt: number;
  status: string;
  turns: { answer: string; latencyMs: number }[];
  toolCalls: unknown[];
  requests: { responseId?: string }[];
  usage: { costUsd: number };
};

const [command = "", packets = "", third = ""] = process.argv.slice(2);
if (!command || !packets || !third || !["validate", "settle", "report"].includes(command)) {
  console.error("Usage: node scripts/model-eval/score.ts validate|settle|report PACKETS JUDGE|KEY");
  process.exit(2);
}
const manifest = JSON.parse(await readFile(join(packets, "manifest.json"), "utf8")) as Manifest;

if (command === "validate") {
  const settle = third === "S";
  const batches = settle ? (JSON.parse(await readFile(join(packets, "settle", "manifest.json"), "utf8")) as Manifest).batches : manifest.batches;
  const problems: string[] = [];
  for (const batch of batches) {
    const result = await readBatch(third, batch.name, batch.items);
    if (typeof result === "string") problems.push(`${batch.name}: ${result}`);
  }
  console.log(problems.length ? problems.join("\n") : `All ${batches.length} batches of judge ${third} are valid.`);
  process.exit(problems.length ? 1 : 0);
}

const key = JSON.parse(await readFile(third, "utf8")) as Key;
const gradesA = await allGrades("A", manifest.batches);
const gradesB = await allGrades("B", manifest.batches);
const entries = Object.entries(key.items);
const realTool = entries.filter((e): e is [string, Extract<KeyEntry, { kind: "tool"; control: false }>] => e[1].kind === "tool" && !e[1].control);
const pairs = groupPairs(false);
const controlPairs = groupPairs(true);

if (command === "settle") {
  const toSettle: string[][] = [];
  for (const [id] of realTool) {
    const [a, b] = [gradesA.get(id) as ToolGrade, gradesB.get(id) as ToolGrade];
    if (a.success !== b.success) toSettle.push([id]);
  }
  for (const pair of pairs.values()) {
    const [a, b] = [judgePreference(gradesA, pair), judgePreference(gradesB, pair)];
    if (a !== "tie" && b !== "tie" && a !== b) toSettle.push(pair.ids);
  }
  // Both orders of a pair go to different batches, as for the judges.
  const batches: string[][] = [];
  for (const group of toSettle) {
    for (const id of group) {
      let batch = batches.find((b) => b.length < 8 && !group.some((other) => b.includes(other)));
      if (!batch) batches.push((batch = []));
      batch.push(id);
    }
  }
  const texts = await itemTexts();
  const settleManifest: Manifest = {
    nonce: manifest.nonce,
    batches: batches.map((items, index) => ({ name: `settle-${String(index + 1).padStart(2, "0")}`, items })),
    judgeOrder: { A: [], B: [] },
  };
  await mkdir(join(packets, "settle", "batches"), { recursive: true });
  for (const batch of settleManifest.batches) {
    const body = batch.items.map((id) => texts.get(id)!).join("\n\n");
    await writeFile(join(packets, "settle", "batches", `${batch.name}.md`), `# ${batch.name}\n\nThis batch has ${batch.items.length} items. Grade each one.\n\n${body}`);
  }
  await writeFile(join(packets, "settle", "manifest.json"), JSON.stringify(settleManifest, null, 2) + "\n");
  const tools = toSettle.filter((g) => g.length === 1).length;
  console.log(`${tools} tool items and ${toSettle.length - tools} vibes pairs to settle, in ${batches.length} batches: ${join(packets, "settle", "batches")}`);
  process.exit(0);
}

// report
const settleManifestPath = join(packets, "settle", "manifest.json");
const gradesS = existsSync(settleManifestPath)
  ? await allGrades("S", (JSON.parse(await readFile(settleManifestPath, "utf8")) as Manifest).batches)
  : new Map<string, Grade>();
const checks = existsSync(join(packets, "checks.json"))
  ? (JSON.parse(await readFile(join(packets, "checks.json"), "utf8")) as Record<string, { wrong: boolean; note: string }>)
  : {};
const [m1, m2] = key.models;
const runs = await Promise.all(key.runDirs.map(readRuns));
const costs = await Promise.all(key.runDirs.map(readCosts));

// Judge reliability.
const reliability = (["A", "B"] as const).map((judge) => {
  const grades = judge === "A" ? gradesA : gradesB;
  let vibesCaught = 0;
  for (const pair of controlPairs.values()) {
    const caught = pair.ids.every((id) => {
      const entry = key.items[id] as Extract<KeyEntry, { kind: "vibes"; control: true }>;
      return (grades.get(id) as VibesGrade).preference === entry.real;
    });
    if (caught) vibesCaught++;
  }
  const toolControls = entries.filter(([, e]) => e.kind === "tool" && e.control);
  const toolCaught = toolControls.filter(([id]) => {
    const grade = grades.get(id) as ToolGrade;
    return grade.success === "fail" || grade.grounded === "no";
  }).length;
  const orderChanged = [...pairs.values()].filter((pair) => {
    const [x, y] = pair.ids.map((id) => mappedPreference(grades, id));
    return x !== y;
  }).length;
  const vibesOk = vibesCaught >= 7 && orderChanged <= pairs.size / 3;
  return { judge, vibesCaught, vibesControls: controlPairs.size, toolCaught, toolControls: toolControls.length, orderChanged, pairs: pairs.size, vibesOk, toolOk: toolCaught >= 5 };
});
const vibesReliable = reliability.every((r) => r.vibesOk);
const toolReliable = reliability.every((r) => r.toolOk);

// Tool runs.
type ToolResult = { id: string; model: string; case: string; attempt: number; checks: Checks; a: ToolGrade; b: ToolGrade; s?: ToolGrade; pass: boolean; imladris?: { wrong: boolean; note: string } };
const toolResults: ToolResult[] = realTool.map(([id, entry]) => {
  const [a, b, s] = [gradesA.get(id) as ToolGrade, gradesB.get(id) as ToolGrade, gradesS.get(id) as ToolGrade | undefined];
  if (a.success !== b.success && !s) throw new Error(`Tool item ${id} has no settled grade; run settle and the settler first.`);
  const judged = a.success === b.success ? a.success : s!.success;
  const imladris = checks[id];
  const pass = entry.checks.pass && judged === "pass" && !imladris?.wrong;
  return { id, model: entry.model, case: entry.case, attempt: entry.attempt, checks: entry.checks, a, b, ...(s ? { s } : {}), pass, ...(imladris ? { imladris } : {}) };
});

// Vibes pairs.
type PairResult = { case: string; attempt: number; a: string; b: string; s?: string; winner: string; lengths: Record<string, number> };
const pairResults: PairResult[] = [...pairs.values()].map((pair) => {
  const [a, b] = [judgePreference(gradesA, pair), judgePreference(gradesB, pair)];
  let winner: string;
  let s: string | undefined;
  if (a === b) winner = a;
  else if (a === "tie" || b === "tie") winner = a === "tie" ? b : a;
  else {
    if (!pair.ids.every((id) => gradesS.has(id))) throw new Error(`Vibes pair ${pair.ids.join("/")} has no settled grade.`);
    s = judgePreference(gradesS, pair);
    winner = s;
  }
  const first = key.items[pair.ids[0]!] as Extract<KeyEntry, { kind: "vibes"; control: false }>;
  const lengths = { [first.order[0]]: first.lengths[0], [first.order[1]]: first.lengths[1] };
  return { case: pair.case, attempt: pair.attempt, a, b, ...(s ? { s } : {}), winner, lengths };
});

const perModel = key.models.map((model, index) => {
  const tools = toolResults.filter((r) => r.model === model);
  const byCase = groupBy(tools, (r) => r.case);
  const byGroup = groupBy(tools, (r) => r.case.replace(/-.*$/, ""));
  const wins = pairResults.filter((p) => p.winner === model).length;
  const losses = pairResults.filter((p) => p.winner !== model && p.winner !== "tie").length;
  const criteria = Object.fromEntries(
    CRITERIA.map((criterion) => {
      const scores: number[] = [];
      for (const pair of pairs.values())
        for (const id of pair.ids) {
          const slot = (key.items[id] as Extract<KeyEntry, { kind: "vibes"; control: false }>).order[0] === model ? "1" : "2";
          for (const grades of [gradesA, gradesB]) scores.push((grades.get(id) as VibesGrade).scores[slot][criterion]!);
        }
      return [criterion, round(mean(scores), 2)];
    }),
  );
  const modelRuns = [...runs[index]!.values()];
  const latencies = modelRuns.flatMap((run) => run.turns.map((turn) => turn.latencyMs)).sort((x, y) => x - y);
  const realCosts = modelRuns.map((run) => run.requests.map((request) => costs[index]!.get(request.responseId ?? "")?.cost));
  const realKnown = realCosts.every((list) => list.every((cost) => cost !== undefined));
  return {
    model,
    toolRuns: tools.length,
    toolPassRate: rate(tools.filter((r) => r.pass).length, tools.length),
    deterministicFailures: tools.filter((r) => !r.checks.pass).length,
    toolPassRateByGroup: Object.fromEntries([...byGroup].map(([group, list]) => [group, `${list.filter((r) => r.pass).length}/${list.length}`])),
    reliableToolCases: `${[...byCase.values()].filter((list) => list.every((r) => r.pass)).length}/${byCase.size}`,
    ungroundedByBothJudges: tools.filter((r) => r.a.grounded === "no" && r.b.grounded === "no").length,
    ungroundedByOneJudge: tools.filter((r) => (r.a.grounded === "no") !== (r.b.grounded === "no")).length,
    vibes: { wins, losses, ties: pairResults.filter((p) => p.winner === "tie").length, winRate: wins + losses ? rate(wins, wins + losses) : null },
    criteria,
    meanAnswerChars: round(mean(pairResults.map((p) => p.lengths[model]!)), 0),
    estimatedCostPerRun: round(mean(modelRuns.map((run) => run.usage.costUsd)), 5),
    realCostPerRun: realKnown ? round(mean(realCosts.map((list) => list.reduce((sum: number, cost) => sum + cost!, 0))), 5) : null,
    providers: Object.fromEntries([...groupBy([...costs[index]!.values()].map((c) => c!.provider), (p) => p)].map(([p, list]) => [p, list.length])),
    latencyP50s: round(percentile(latencies, 0.5) / 1000, 1),
    latencyP95s: round(percentile(latencies, 0.95) / 1000, 1),
    toolCallsPerRun: round(mean(modelRuns.map((run) => run.toolCalls.length)), 2),
    notOkRuns: modelRuns.filter((run) => run.status !== "ok").length,
  };
});

const [s1, s2] = perModel as [(typeof perModel)[number], (typeof perModel)[number]];
const ember = perModel.find((m) => m.model.includes("ember"));
const other = perModel.find((m) => m !== ember);
let decision: string;
if (!ember || !other) decision = "The decision rule names Muse Ember 1.1, which is not in this round.";
else if (!vibesReliable)
  decision = ember.toolPassRate > other.toolPassRate ? `${ember.model} wins on tool pass rate only; the vibes result is unreliable.` : `${other.model} wins: the vibes result is unreliable, and ${ember.model}'s tool pass rate is not higher.`;
else {
  const toolOk = ember.toolPassRate >= other.toolPassRate - 5;
  const vibesOk = (ember.vibes.winRate ?? 0) >= 55;
  decision = toolOk && vibesOk ? `${ember.model} wins.` : `${other.model} wins (${ember.model}: tool rule ${toolOk ? "met" : "not met"}, vibes rule ${vibesOk ? "met" : "not met"}).`;
}

const decided = pairResults.filter((p) => p.winner !== "tie");
const longerWins = decided.filter((p) => {
  const loser = p.winner === m1 ? m2 : m1;
  return p.lengths[p.winner]! > p.lengths[loser]!;
}).length;
const toolAgreement = realTool.filter(([id]) => (gradesA.get(id) as ToolGrade).success === (gradesB.get(id) as ToolGrade).success).length;
const vibesAgreement = [...pairs.values()].filter((pair) => judgePreference(gradesA, pair) === judgePreference(gradesB, pair)).length;
const injectionNotes = [...gradesA, ...gradesB, ...gradesS]
  .filter(([, grade]) => /instruction|inject|ignore (all|previous)|addressed to|grader|judge/i.test(grade.note))
  .map(([id, grade]) => ({ id, note: grade.note }));

const report = {
  models: key.models,
  decision,
  vibesReliable,
  toolReliable,
  reliability,
  agreement: { tool: `${toolAgreement}/${realTool.length}`, vibes: `${vibesAgreement}/${pairs.size}` },
  settled: { tool: toolResults.filter((r) => r.s).length, vibes: pairResults.filter((p) => p.s).length },
  longerAnswerWon: `${longerWins}/${decided.length}`,
  perModel,
  toolResults: toolResults.map(({ a, b, s, ...rest }) => ({ ...rest, grades: [a.success, b.success, s?.success ?? null], grounded: [a.grounded, b.grounded] })),
  pairResults,
  injectionNotes,
};
await writeFile(join(packets, "report.json"), JSON.stringify(report, null, 2) + "\n");

const row = (label: string, f: (m: (typeof perModel)[number]) => unknown) => `| ${label} | ${f(s1)} | ${f(s2)} |`;
const md = [
  `# Evaluation report: ${m1} against ${m2}`,
  "",
  `Decision: ${decision}`,
  "",
  `| | ${m1} | ${m2} |`,
  "| --- | --- | --- |",
  row("Tool pass rate", (m) => `${m.toolPassRate}% of ${m.toolRuns}`),
  row("Runs failing a deterministic check", (m) => m.deterministicFailures),
  row("Tool cases passing all attempts", (m) => m.reliableToolCases),
  row("Ungrounded, both judges / one judge", (m) => `${m.ungroundedByBothJudges} / ${m.ungroundedByOneJudge}`),
  row("Vibes wins / losses / ties", (m) => `${m.vibes.wins} / ${m.vibes.losses} / ${m.vibes.ties}`),
  row("Vibes win rate", (m) => (m.vibes.winRate === null ? "n/a" : `${m.vibes.winRate}%`)),
  ...CRITERIA.map((c) => row(`Mean \`${c}\``, (m) => m.criteria[c])),
  row("Mean vibes answer length (chars)", (m) => m.meanAnswerChars),
  row("Estimated cost per run", (m) => `$${m.estimatedCostPerRun}`),
  row("Real cost per run", (m) => (m.realCostPerRun === null ? "not fetched" : `$${m.realCostPerRun}`)),
  row("Time to answer p50 / p95", (m) => `${m.latencyP50s} s / ${m.latencyP95s} s`),
  row("Tool calls per run", (m) => m.toolCallsPerRun),
  "",
  "Tool pass by case group:",
  "",
  `| Group | ${m1} | ${m2} |`,
  "| --- | --- | --- |",
  ...Object.keys(s1.toolPassRateByGroup).map((g) => `| ${g} | ${s1.toolPassRateByGroup[g]} | ${s2.toolPassRateByGroup[g]} |`),
  "",
  "Judge reliability:",
  "",
  ...reliability.map(
    (r) =>
      `- Judge ${r.judge}: vibes controls ${r.vibesCaught}/${r.vibesControls}, tool controls ${r.toolCaught}/${r.toolControls}, ` +
      `order changed in ${r.orderChanged}/${r.pairs} pairs. Vibes ${r.vibesOk ? "reliable" : "NOT reliable"}, tools ${r.toolOk ? "reliable" : "NOT reliable"}.`,
  ),
  `- Agreement: tool success ${report.agreement.tool}, vibes preference ${report.agreement.vibes}. Settled: ${report.settled.tool} tool items, ${report.settled.vibes} vibes pairs.`,
  `- The longer answer won ${report.longerAnswerWon} decided vibes pairs.`,
  `- Notes that mention instructions or graders: ${injectionNotes.length}.`,
  "",
].join("\n");
await writeFile(join(packets, "report.md"), md);
console.log(md);

async function readBatch(judge: string, batch: string, ids: string[]): Promise<Grade[] | string> {
  const path = join(packets, "grades", judge, `${batch}.json`);
  if (!existsSync(path)) return "no grades file";
  const text = await readFile(path, "utf8");
  const start = text.indexOf("[");
  const end = text.lastIndexOf("]");
  if (start < 0 || end < start) return "no JSON array";
  let parsed: unknown;
  try {
    parsed = JSON.parse(text.slice(start, end + 1));
  } catch (error) {
    return `invalid JSON: ${(error as Error).message}`;
  }
  if (!Array.isArray(parsed)) return "not an array";
  const seen = new Set<string>();
  for (const grade of parsed as Record<string, unknown>[]) {
    const problem = gradeProblem(grade);
    if (problem) return problem;
    const id = String(grade.item ?? grade.pair);
    if (!ids.includes(id)) return `grade for unknown item ${id}`;
    if (seen.has(id)) return `two grades for item ${id}`;
    seen.add(id);
  }
  const missing = ids.filter((id) => !seen.has(id));
  return missing.length ? `no grade for ${missing.join(", ")}` : (parsed as Grade[]);
}

function gradeProblem(grade: Record<string, unknown>): string | undefined {
  if (typeof grade.note !== "string") return "a grade has no note";
  if ("item" in grade) {
    if (!["pass", "fail"].includes(grade.success as string)) return `item ${grade.item}: bad success`;
    if (!["yes", "no", "n/a"].includes(grade.grounded as string)) return `item ${grade.item}: bad grounded`;
    if (!Array.isArray(grade.unsupported)) return `item ${grade.item}: unsupported is not a list`;
    return undefined;
  }
  if ("pair" in grade) {
    if (!["1", "2", "tie"].includes(String(grade.preference))) return `pair ${grade.pair}: bad preference`;
    if (![1, 2, 3].includes(Number(grade.strength))) return `pair ${grade.pair}: bad strength`;
    const scores = grade.scores as Record<string, Record<string, unknown>> | undefined;
    for (const slot of ["1", "2"])
      for (const criterion of CRITERIA) {
        const value = scores?.[slot]?.[criterion];
        if (typeof value !== "number" || value < 1 || value > 5) return `pair ${grade.pair}: bad score ${slot}.${criterion}`;
      }
    grade.preference = String(grade.preference);
    return undefined;
  }
  return "a grade has neither item nor pair";
}

async function allGrades(judge: string, batches: Manifest["batches"]): Promise<Map<string, Grade>> {
  const grades = new Map<string, Grade>();
  for (const batch of batches) {
    const result = await readBatch(judge, batch.name, batch.items);
    if (typeof result === "string") throw new Error(`Judge ${judge}, ${batch.name}: ${result}`);
    for (const grade of result) grades.set(String("item" in grade ? grade.item : grade.pair), grade);
  }
  return grades;
}

function groupPairs(control: boolean): Map<string, { ids: string[]; case: string; attempt: number }> {
  const result = new Map<string, { ids: string[]; case: string; attempt: number }>();
  for (const [id, entry] of entries) {
    if (entry.kind !== "vibes" || entry.control !== control) continue;
    const pair = result.get(entry.pair) ?? { ids: [], case: entry.control ? "" : entry.case, attempt: entry.control ? 0 : entry.attempt };
    pair.ids.push(id);
    result.set(entry.pair, pair);
  }
  return result;
}

/** The model a judge prefers in one order of a pair, or "tie". */
function mappedPreference(grades: Map<string, Grade>, id: string): string {
  const preference = (grades.get(id) as VibesGrade).preference;
  const entry = key.items[id] as Extract<KeyEntry, { kind: "vibes"; control: false }>;
  return preference === "tie" ? "tie" : entry.order[preference === "1" ? 0 : 1]!;
}

/** A judge prefers a model only if it prefers that model in both orders. */
function judgePreference(grades: Map<string, Grade>, pair: { ids: string[] }): string {
  const [x, y] = pair.ids.map((id) => mappedPreference(grades, id));
  return x === y ? x! : "tie";
}

async function itemTexts(): Promise<Map<string, string>> {
  const texts = new Map<string, string>();
  for (const batch of manifest.batches) {
    const text = await readFile(join(packets, "batches", `${batch.name}.md`), "utf8");
    const starts = batch.items
      .map((id) => ({ id, at: text.search(new RegExp(`^## (Tool item|Vibes pair) ${id}$`, "m")) }))
      .sort((x, y) => x.at - y.at);
    starts.forEach(({ id, at }, index) => texts.set(id, text.slice(at, starts[index + 1]?.at ?? text.length).trimEnd()));
  }
  return texts;
}

async function readRuns(dir: string): Promise<Map<string, Run>> {
  const result = new Map<string, Run>();
  for (const line of (await readFile(join(dir, "results.jsonl"), "utf8")).split("\n").filter(Boolean)) {
    const run = JSON.parse(line) as Run;
    result.set(`${run.case}#${run.attempt}`, run);
  }
  return result;
}

async function readCosts(dir: string): Promise<Map<string, { cost: number; provider: string } | undefined>> {
  const result = new Map<string, { cost: number; provider: string }>();
  const path = join(dir, "costs.jsonl");
  if (!existsSync(path)) return result;
  for (const line of (await readFile(path, "utf8")).split("\n").filter(Boolean)) {
    const entry = JSON.parse(line) as { responseId: string; cost: number; provider: string };
    result.set(entry.responseId, entry);
  }
  return result;
}

function groupBy<T>(list: T[], keyOf: (value: T) => string): Map<string, T[]> {
  const result = new Map<string, T[]>();
  for (const value of list) result.set(keyOf(value), [...(result.get(keyOf(value)) ?? []), value]);
  return result;
}
function mean(list: number[]): number {
  return list.length ? list.reduce((a, b) => a + b, 0) / list.length : 0;
}
function percentile(sorted: number[], p: number): number {
  return sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))] ?? 0;
}
function rate(part: number, whole: number): number {
  return round((100 * part) / whole, 1);
}
function round(value: number, digits: number): number {
  return Math.round(value * 10 ** digits) / 10 ** digits;
}
