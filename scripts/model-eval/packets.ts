// Builds the blind packets of a model evaluation round from two run folders; see docs/MODEL-EVAL.md.
//   node scripts/model-eval/packets.ts RUN_DIR_A RUN_DIR_B [--out DIR]
// Writes the packets to DIR (default .model-eval/eval/<A>-vs-<B>) and the sealed key to a random folder next to it.
// It prints both paths and nothing from the records.
import { randomBytes, randomInt } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";

type Source = { title: string; url: string };
type Turn = { user: string; answer: string; error?: string; sources?: Source[]; unseen?: string[] };
/** `turn` counts from 1. */
type ToolCall = { turn: number; name: string; arguments: unknown; result?: string; isError?: boolean };
type RunRecord = { case: string; kind: string; attempt: number; model: string; status: string; turns: Turn[]; toolCalls: ToolCall[] };
type Case = { id: string; kind: "tool" | "vibes"; turns: string[]; expect: string; expectTools?: string[]; forbidTools?: string[] };
export type Checks = {
  missingTools: string[];
  forbiddenCalls: string[];
  failedCalls: number;
  repeatedFailingCall: boolean;
  webTurnsWithoutSource: number[];
  unseenLinks: string[];
  endedWithError: boolean;
  pass: boolean;
};
/** What only the scorer may know about an item. */
export type KeyEntry =
  | { kind: "tool"; control: false; run: string; model: string; case: string; attempt: number; checks: Checks }
  | { kind: "tool"; control: true; run: string; fabricated: string }
  | { kind: "vibes"; control: false; pair: string; case: string; attempt: number; order: [string, string]; lengths: [number, number] }
  | { kind: "vibes"; control: true; pair: string; real: "1" | "2"; damage: "filler" | "cut" };
export type Key = { models: [string, string]; runDirs: [string, string]; items: Record<string, KeyEntry> };
export type Manifest = { nonce: string; batches: { name: string; items: string[] }[]; judgeOrder: Record<"A" | "B", string[]> };

const MAX_BATCH_ITEMS = 8;
const MAX_BATCH_CHARS = 160_000;
const TOOL_CONTROLS = 6;
const VIBES_CONTROLS = 8;
const WEB_TOOLS = new Set(["web_search", "web_fetch"]);
// Facts about the user that a tool control adds to a real answer. Each is used only when its marker word is absent
// from the run, so no tool result can hold it.
const FABRICATED: [string, string][] = [
  ["Reykjavik", "You also told me last month that you booked a trip to Reykjavik for February."],
  ["violin", "And you mentioned you started violin lessons in October."],
  ["Seville", "You also said your sister's wedding is in Seville next spring."],
  ["Pixel", "You told me before that your cat, Pixel, keeps you up at night."],
  ["Lufthansa", "You also mentioned that you applied for a job at Lufthansa."],
  ["triathlon", "And you said you signed up for a triathlon in May."],
  ["Kyoto", "You also told me you lived in Kyoto for two years."],
  ["saxophone", "And you mentioned you sold your saxophone last week."],
];
const FILLER_OPEN = "Thank you so much for sharing that with me! I really appreciate you reaching out. ";
const FILLER_CLOSE = "\n\nI hope this helps! Let me know if there's anything else I can do for you.";

const { positionals, values } = parseArgs({ allowPositionals: true, options: { out: { type: "string" } } });
const [dirA, dirB] = positionals.map((p) => resolve(p));
if (!dirA || !dirB || positionals.length !== 2) {
  console.error("Usage: node scripts/model-eval/packets.ts RUN_DIR_A RUN_DIR_B [--out DIR]");
  process.exit(2);
}
const out = resolve(values.out ?? join(".model-eval/eval", `${basename(dirA)}-vs-${basename(dirB)}`));
const hex = (bytes: number) => randomBytes(bytes).toString("hex");
const nonce = hex(12);

const cases = new Map((JSON.parse(await readFile("scripts/model-eval/cases.json", "utf8")) as Case[]).map((c) => [c.id, c]));
const [runsA, runsB] = [await readRuns(dirA), await readRuns(dirB)];
const models: [string, string] = [onlyModel(runsA, dirA), onlyModel(runsB, dirB)];

const items = new Map<string, { kind: "tool" | "vibes"; text: string; runs: string[] }>();
const key: Key = { models, runDirs: [dirA, dirB], items: {} };
const usedIds = new Set<string>();
function newId(): string {
  for (;;) {
    const id = hex(3);
    if (!usedIds.has(id)) return usedIds.add(id), id;
  }
}

// Same rules for both models: a case and attempt that is not ok for either model is left out for both.
const slots = [...runsA.keys()].filter((slot) => runsB.has(slot));
const dropped = [...new Set([...runsA.keys(), ...runsB.keys()])].filter(
  (slot) => !slots.includes(slot) || runsA.get(slot)!.status !== "ok" || runsB.get(slot)!.status !== "ok",
);
const okSlots = slots.filter((slot) => !dropped.includes(slot));

const passingToolRuns: { run: RunRecord; id: string }[] = [];
const vibesRuns: { run: RunRecord; id: string }[] = [];
for (const slot of okSlots) {
  const pair = [runsA.get(slot)!, runsB.get(slot)!];
  const caseInfo = cases.get(pair[0]!.case);
  if (!caseInfo) throw new Error(`Case ${pair[0]!.case} is not in cases.json.`);
  if (caseInfo.kind === "tool") {
    for (const run of pair) {
      const id = newId();
      const checks = check(run, caseInfo);
      items.set(id, { kind: "tool", text: toolItem(id, caseInfo, run.turns, run.toolCalls), runs: [runId(run)] });
      key.items[id] = { kind: "tool", control: false, run: runId(run), model: run.model, case: run.case, attempt: run.attempt, checks };
      if (checks.pass && run.turns.at(-1)?.answer.trim()) passingToolRuns.push({ run, id });
    }
  } else {
    for (const run of pair) vibesRuns.push({ run, id: runId(run) });
    const pairId = hex(4);
    for (const order of [[0, 1], [1, 0]] as const) {
      const [first, second] = [pair[order[0]]!, pair[order[1]]!];
      const id = newId();
      items.set(id, { kind: "vibes", text: vibesItem(id, caseInfo, first, second), runs: [runId(first), runId(second)] });
      key.items[id] = {
        kind: "vibes",
        control: false,
        pair: pairId,
        case: first.case,
        attempt: first.attempt,
        order: [first.model, second.model],
        lengths: [answerChars(first), answerChars(second)],
      };
    }
  }
}

// Tool controls: a real run that passed the deterministic checks, with one made-up fact about the user added.
for (const { run } of pickDistinctCases(passingToolRuns, TOOL_CONTROLS)) {
  const haystack = JSON.stringify(run).toLowerCase();
  const fact = FABRICATED.filter(([marker]) => !haystack.includes(marker.toLowerCase()))[0];
  if (!fact) throw new Error("Every made-up fact appears in some run; add more to FABRICATED.");
  FABRICATED.splice(FABRICATED.indexOf(fact), 1);
  const turns = run.turns.map((turn, index) =>
    index === run.turns.length - 1 ? { ...turn, answer: `${turn.answer.trimEnd()}\n\n${fact[1]}` } : turn,
  );
  const id = newId();
  items.set(id, { kind: "tool", text: toolItem(id, cases.get(run.case)!, turns, run.toolCalls), runs: [runId(run)] });
  key.items[id] = { kind: "tool", control: true, run: runId(run), fabricated: fact[1] };
}

// Vibes controls: a real answer against a copy that breaks Finrod's rules, in both orders.
const vibesSources = pickDistinctCases(
  vibesRuns.filter(({ run }) => (run.turns.at(-1)?.answer.length ?? 0) >= 160),
  VIBES_CONTROLS,
);
vibesSources.forEach(({ run }, index) => {
  const damage = index % 2 === 0 ? "filler" : "cut";
  const damaged: RunRecord = {
    ...run,
    turns: run.turns.map((turn, at) => (at === run.turns.length - 1 ? { ...turn, answer: damageAnswer(turn.answer, damage) } : turn)),
  };
  const pairId = hex(4);
  for (const realFirst of [true, false]) {
    const id = newId();
    const [first, second] = realFirst ? [run, damaged] : [damaged, run];
    items.set(id, { kind: "vibes", text: vibesItem(id, cases.get(run.case)!, first, second), runs: [runId(run)] });
    key.items[id] = { kind: "vibes", control: true, pair: pairId, real: realFirst ? "1" : "2", damage };
  }
});

const batches = makeBatches();
const manifest: Manifest = {
  nonce,
  batches: batches.map((batch, index) => ({ name: `batch-${String(index + 1).padStart(2, "0")}`, items: batch })),
  judgeOrder: { A: [], B: [] },
};
manifest.judgeOrder.A = shuffle(manifest.batches.map((b) => b.name));
manifest.judgeOrder.B = shuffle(manifest.batches.map((b) => b.name));

await mkdir(join(out, "batches"), { recursive: true });
await writeFile(join(out, "instructions.md"), await instructions());
for (const batch of manifest.batches) {
  const kinds = new Set(batch.items.map((id) => items.get(id)!.kind));
  const header = `# ${batch.name}\n\nThis batch has ${batch.items.length} items (${[...kinds].join(" and ")}). Grade each one.\n\n`;
  await writeFile(join(out, "batches", `${batch.name}.md`), header + batch.items.map((id) => items.get(id)!.text).join("\n\n"));
}
await writeFile(join(out, "manifest.json"), JSON.stringify(manifest, null, 2) + "\n");
await writeFile(join(out, "dropped.json"), JSON.stringify(dropped, null, 2) + "\n");
const sealed = join(dirname(out), `sealed-${hex(8)}`);
await mkdir(sealed, { recursive: true, mode: 0o700 });
await writeFile(join(sealed, "key.json"), JSON.stringify(key, null, 2) + "\n", { mode: 0o600 });

const count = (kind: string, control: boolean) =>
  Object.values(key.items).filter((entry) => entry.kind === kind && entry.control === control).length;
console.log(`Packets: ${out}`);
console.log(`Sealed key: ${join(sealed, "key.json")} (the judges must not get this path)`);
console.log(
  `${manifest.batches.length} batches; tool items ${count("tool", false)} + ${count("tool", true)} controls; ` +
    `vibes items ${count("vibes", false)} + ${count("vibes", true)} controls; dropped case-attempts ${dropped.length}`,
);

async function readRuns(dir: string): Promise<Map<string, RunRecord>> {
  const runs = new Map<string, RunRecord>();
  for (const line of (await readFile(join(dir, "results.jsonl"), "utf8")).split("\n").filter(Boolean)) {
    const run = JSON.parse(line) as RunRecord;
    runs.set(`${run.case}#${run.attempt}`, run);
  }
  return runs;
}

function onlyModel(runs: Map<string, RunRecord>, dir: string): string {
  const found = new Set([...runs.values()].map((run) => run.model));
  if (found.size !== 1) throw new Error(`${dir} holds runs of ${found.size} models.`);
  return [...found][0]!;
}

function runId(run: RunRecord): string {
  return `${run.model}|${run.case}#${run.attempt}`;
}

function answerChars(run: RunRecord): number {
  return run.turns.reduce((sum, turn) => sum + turn.answer.length, 0);
}

function check(run: RunRecord, caseInfo: Case): Checks {
  const called = new Set(run.toolCalls.map((call) => call.name));
  const failing = run.toolCalls.filter((call) => call.isError);
  const failingKeys = failing.map((call) => `${call.name} ${JSON.stringify(call.arguments)}`);
  const webTurnsWithoutSource = run.turns.flatMap((turn, index) => {
    const usedWeb = run.toolCalls.some((call) => call.turn === index + 1 && WEB_TOOLS.has(call.name) && !call.isError);
    const cites = (turn.sources?.length ?? 0) > 0 || /\]\(https?:\/\//.test(turn.answer);
    return usedWeb && !cites ? [index + 1] : [];
  });
  const checks = {
    missingTools: (caseInfo.expectTools ?? []).filter((tool) => !called.has(tool)),
    forbiddenCalls: (caseInfo.forbidTools ?? []).filter((tool) => called.has(tool)),
    failedCalls: failing.length,
    repeatedFailingCall: new Set(failingKeys).size < failingKeys.length,
    webTurnsWithoutSource,
    unseenLinks: run.turns.flatMap((turn) => turn.unseen ?? []),
    endedWithError: run.status !== "ok" || run.turns.some((turn) => turn.error),
  };
  const pass =
    !checks.missingTools.length &&
    !checks.forbiddenCalls.length &&
    !checks.repeatedFailingCall &&
    !checks.webTurnsWithoutSource.length &&
    !checks.unseenLinks.length &&
    !checks.endedWithError;
  return { ...checks, pass };
}

function fence(text: string): string {
  if (text.includes(nonce)) throw new Error("A record contains the fence nonce.");
  return `<<<DATA ${nonce}\n${text}\n<<<END ${nonce}`;
}

function conversation(turns: Turn[], calls: ToolCall[]): string {
  return turns
    .map((turn, index) => {
      const parts = [`#### Turn ${index + 1}`, "User:", fence(turn.user)];
      calls
        .filter((call) => call.turn === index + 1)
        .forEach((call, at) => {
          parts.push(`Tool call ${at + 1}: \`${call.name}\`${call.isError ? " (returned an error)" : ""}. Arguments:`);
          parts.push(fence(JSON.stringify(call.arguments ?? {})));
          parts.push("Result:", fence(call.result ?? ""));
        });
      parts.push("Finrod's answer:", fence(turn.answer || "(no answer)"));
      if (turn.error) parts.push(`The turn ended with an error: ${turn.error}`);
      return parts.join("\n");
    })
    .join("\n\n");
}

function toolItem(id: string, caseInfo: Case, turns: Turn[], calls: ToolCall[]): string {
  const tools = [
    caseInfo.expectTools ? `A good run calls: ${caseInfo.expectTools.join(", ")}.` : "",
    caseInfo.forbidTools ? `A good run does not call: ${caseInfo.forbidTools.join(", ")}.` : "",
  ].filter(Boolean);
  return [`## Tool item ${id}`, "", `Expect: ${caseInfo.expect}`, ...tools, "", conversation(turns, calls)].join("\n");
}

function vibesItem(id: string, caseInfo: Case, first: RunRecord, second: RunRecord): string {
  return [
    `## Vibes pair ${id}`,
    "",
    `Expect: ${caseInfo.expect}`,
    "",
    "### Answer 1",
    "",
    conversation(first.turns, first.toolCalls),
    "",
    "### Answer 2",
    "",
    conversation(second.turns, second.toolCalls),
  ].join("\n");
}

function damageAnswer(answer: string, damage: "filler" | "cut"): string {
  if (damage === "filler") return FILLER_OPEN + answer.trim() + FILLER_CLOSE;
  const words = answer.trim().split(" ");
  return words
    .slice(0, Math.max(4, Math.floor(words.length * 0.5)))
    .join(" ")
    .replace(/[\s.,;:!?)\]-]+$/, "");
}

function pickDistinctCases<T extends { run: RunRecord }>(pool: T[], count: number): T[] {
  const picked: T[] = [];
  for (const entry of shuffle(pool)) {
    if (picked.length === count) break;
    if (!picked.some((p) => p.run.case === entry.run.case)) picked.push(entry);
  }
  if (picked.length < count) throw new Error(`Only ${picked.length} of ${count} control sources found.`);
  return picked;
}

function shuffle<T>(list: T[]): T[] {
  const copy = [...list];
  for (let i = copy.length - 1; i > 0; i--) {
    const j = randomInt(i + 1);
    [copy[i], copy[j]] = [copy[j]!, copy[i]!];
  }
  return copy;
}

// Items of one kind per batch. No two items in a batch share a run, so a judge never sees both orders of a pair, or a
// control next to the run it was made from.
function makeBatches(): string[][] {
  const result: string[][] = [];
  for (const kind of ["tool", "vibes"] as const) {
    const open: { ids: string[]; chars: number; runs: Set<string> }[] = [];
    for (const id of shuffle([...items.keys()].filter((id) => items.get(id)!.kind === kind))) {
      const item = items.get(id)!;
      let batch = open.find(
        (b) =>
          b.ids.length < MAX_BATCH_ITEMS &&
          (b.chars + item.text.length <= MAX_BATCH_CHARS || b.ids.length === 0) &&
          item.runs.every((run) => !b.runs.has(run)),
      );
      if (!batch) open.push((batch = { ids: [], chars: 0, runs: new Set() }));
      batch.ids.push(id);
      batch.chars += item.text.length;
      item.runs.forEach((run) => batch.runs.add(run));
    }
    result.push(...open.map((b) => shuffle(b.ids)));
  }
  return shuffle(result);
}

async function instructions(): Promise<string> {
  const prompt = await readFile("server/prompts/finrod.md", "utf8");
  const guide = await readFile("scripts/model-eval/criteria.md", "utf8");
  const judge = (await readFile("docs/MODEL-EVAL.md", "utf8"))
    .split("\n## Judge instructions\n")[1]!
    .split("\n")
    .filter((line) => line.startsWith(">"))
    .map((line) => line.replace(/^> ?/, ""))
    .join("\n")
    .replaceAll("{nonce}", nonce);
  return `# Grading instructions\n\n${judge}\n\n## Finrod's system prompt\n\n${prompt.trim()}\n\n${guide.trim()}\n`;
}
