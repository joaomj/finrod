import { appendFile, mkdir, readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { createInterface } from "node:readline/promises";
import { ChatGPT } from "../../server/chatgpt.js";
import { checked, openRouter, pool, textOf } from "./models.js";
import { evalDir, loadStream, readJsonl, sha256, snapshotDir, writeAtomic, type Probe, type Ref } from "./data.js";
import judgePrompt from "./prompts/judge.md";
import probePrompt from "./prompts/probe.md";

const goldenDir = (profile: string) => join(evalDir(profile), "golden");
const draftPath = (profile: string) => join(goldenDir(profile), "draft.jsonl");
const reviewPath = (profile: string) => join(goldenDir(profile), "review.jsonl");
/** A preference is a standing instruction on how to answer; search for a message's topic never finds it, so it gets no probe. */
type Kind = Probe["kind"] | "preference";
/** A verdict on a drafted probe, by the user unless `by` says the judge model gave it. */
type Verdict = { id: string; verdict: "accept" | "reject"; kind?: Kind; probe?: string; by?: "judge" };
type Judgment = { id: string; judge: string; promptSha: string; decision: "accept" | "reject" | "unsure"; kind: Probe["kind"]; audit: boolean; raw: Record<string, unknown> };
const judgmentPath = (profile: string) => join(goldenDir(profile), "judge.jsonl");
/** A judgment the judge is less sure of than this goes to the user. */
const MIN_CONFIDENCE = 0.8;
/** About one in ten of the judge's decisions also goes to the user, unseen, to measure how often the judge agrees. */
const audited = (id: string) => parseInt(sha256(`audit ${id}`).slice(0, 2), 16) < 26;

/** The first JSON object in a model's answer; models sometimes add a second one or a note after it. */
function firstJson(text: string): Record<string, unknown> {
  return [...text.matchAll(/\{[^{}]*\}/g)].flatMap(([json]) => {
    try {
      return [JSON.parse(json) as Record<string, unknown>];
    } catch {
      return [];
    }
  })[0] ?? {};
}
type Draft = Omit<Probe, "kind"> & { kind: Kind; snapshot: string; generator: string; promptSha: string };

const FACT = /^\s*- (.+?)\s*\(source: ([^()]+)\)\s*$/;

/** The facts of a snapshot's wiki that cite at least one message search can find; `memory m-...` sources cannot be found. */
async function facts(profile: string, snapshot: string, chatgpt: ChatGPT | undefined) {
  const dir = join(snapshotDir(profile, snapshot), "wiki");
  const stream = new Map((await loadStream(profile, snapshot)).map((message) => [message.id, message]));
  const index = await readFile(join(dir, "index.md"), "utf8");
  const pages = ["core.md", ...[...index.matchAll(/^- \[([^\]]+)\]\(/gm)].map(([, path]) => path!)];
  const found: Omit<Probe, "kind" | "probe">[] = [];
  for (const page of pages) {
    for (const line of (await readFile(join(dir, page), "utf8")).split("\n")) {
      const [, fact, cited] = FACT.exec(line) ?? [];
      if (!fact || !cited) continue;
      const sources: Probe["sources"] = [];
      for (const source of cited.split(",").map((part) => part.trim())) {
        const own = /^#(\d+)$/.exec(source)?.[1];
        const imported = /^chatgpt #c(\d+)$/.exec(source)?.[1];
        const text = own ? stream.get(Number(own))?.text : imported ? chatgpt?.around(Number(imported), 0)[0]?.text : undefined;
        if (text) sources.push({ ref: (own ? `#${own}` : `#c${imported}`) as Ref, text });
      }
      if (sources.length) found.push({ id: sha256(`${page}\n${fact}`).slice(0, 10), fact, page, gold: sources.map((source) => source.ref), sources });
    }
  }
  return found;
}

/**
 * Write a probe for every fact that has none yet in the draft, with `generator` on OpenRouter. A second run only adds
 * what the first did not finish. Half the facts ask for an explicit probe and half for an implicit one, by their ID.
 */
export async function draft(profile: string, snapshot: string, generator: string, limit: number | undefined) {
  const chatgpt = ChatGPT.open(join(profile, "chatgpt", "chatgpt.sqlite"));
  const all = await facts(profile, snapshot, chatgpt);
  const done = new Set((await readJsonl<Draft>(draftPath(profile))).map((item) => item.id));
  const todo = all.filter((fact) => !done.has(fact.id)).slice(0, limit);
  console.log(`${all.length} facts with a findable source; ${done.size} drafted; drafting ${todo.length} with ${generator}.`);
  const { models, byId } = await openRouter([generator]);
  const model = byId.get(generator)!;
  const promptSha = sha256(probePrompt).slice(0, 12);
  await mkdir(goldenDir(profile), { recursive: true, mode: 0o700 });
  await pool(todo, 4, async (fact) => {
    const kind: Probe["kind"] = parseInt(fact.id.slice(-1), 16) % 2 ? "implicit" : "explicit";
    const content = JSON.stringify({ kind, fact: fact.fact, user_said: fact.sources.map((source) => source.text) });
    const answer = checked(await models.completeSimple(model, { systemPrompt: probePrompt.trim(), messages: [{ role: "user", content, timestamp: Date.now() }] }, { temperature: 0, maxTokens: 2000 }), `Drafting a probe for ${fact.id}`);
    const made = firstJson(textOf(answer)) as { kind?: string; probe?: string };
    const valid = made.kind === "preference" || ((made.kind === "explicit" || made.kind === "implicit") && made.probe?.trim());
    if (!valid) throw new Error(`${generator} answered ${fact.id} without a kind and a probe: ${textOf(answer).slice(0, 200)}`);
    const item: Draft = { ...fact, kind: made.kind as Kind, probe: made.probe?.trim() ?? "", snapshot, generator, promptSha };
    await appendFile(draftPath(profile), `${JSON.stringify(item)}\n`, { mode: 0o600 });
  });
}

/**
 * Have `judge` check every drafted probe that it has not judged: does the probe leak the fact, does a good answer need
 * the fact, is the fact an instruction, does the kind fit. A sure accept or reject becomes the probe's verdict; an unsure
 * one, and an unseen sample of the sure ones, are left for the user's review. Preferences are left for the user too.
 */
export async function judge(profile: string, judgeModel: string) {
  const items = (await readJsonl<Draft>(draftPath(profile))).filter((item) => item.kind !== "preference");
  const done = new Set((await readJsonl<Judgment>(judgmentPath(profile))).map((judgment) => judgment.id));
  const user = await verdicts(profile);
  const todo = items.filter((item) => !done.has(item.id) && !user.has(item.id));
  console.log(`${items.length} probes; ${done.size} judged; judging ${todo.length} with ${judgeModel}.`);
  const { models, byId } = await openRouter([judgeModel]);
  const promptSha = sha256(judgePrompt).slice(0, 12);
  await pool(todo, 4, async (item) => {
    const content = JSON.stringify({ fact: item.fact, user_said: item.sources.map((source) => source.text), probe: item.probe, kind: item.kind });
    const answer = await models.completeSimple(byId.get(judgeModel)!, { systemPrompt: judgePrompt.trim(), messages: [{ role: "user", content, timestamp: Date.now() }] }, { temperature: 0, maxTokens: 2000 });
    // A provider's content filter refuses some of the user's personal subjects; the user judges those instead.
    const filtered = answer.stopReason === "error" && /content_filter/.test(answer.errorMessage ?? "");
    const raw = filtered ? { refused: answer.errorMessage ?? "content_filter" } : firstJson(textOf(checked(answer, `Judging ${item.id}`)));
    const confidence = typeof raw.confidence === "number" ? raw.confidence : 0;
    const kind = raw.kind === "explicit" || raw.kind === "implicit" ? raw.kind : (item.kind as Probe["kind"]);
    const bad = raw.leaks_answer === true || raw.needs_fact === false || raw.is_instruction === true;
    const good = raw.leaks_answer === false && raw.needs_fact === true && raw.is_instruction === false && raw.natural === true;
    const decision = confidence < MIN_CONFIDENCE ? "unsure" : bad ? "reject" : good ? "accept" : "unsure";
    const judgment: Judgment = { id: item.id, judge: judgeModel, promptSha, decision, kind, audit: decision !== "unsure" && audited(item.id), raw };
    await appendFile(judgmentPath(profile), `${JSON.stringify(judgment)}\n`, { mode: 0o600 });
    if (decision !== "unsure" && !judgment.audit) {
      const verdict: Verdict = { id: item.id, verdict: decision, ...(kind === item.kind ? {} : { kind }), by: "judge" };
      await appendFile(reviewPath(profile), `${JSON.stringify(verdict)}\n`, { mode: 0o600 });
    }
  });
  const judgments = await readJsonl<Judgment>(judgmentPath(profile));
  const count = (test: (judgment: Judgment) => boolean) => judgments.filter(test).length;
  console.log(`Judge: ${count((j) => j.decision === "accept")} accepted, ${count((j) => j.decision === "reject")} rejected, ${count((j) => j.decision === "unsure")} unsure; ${count((j) => j.audit)} sure ones sampled for you.`);
  const left = (await readJsonl<Draft>(draftPath(profile))).length - (await verdicts(profile)).size;
  console.log(`${left} probes wait for your review: memory-eval golden review`);
}

/** The latest verdict on each drafted probe. */
async function verdicts(profile: string) {
  return new Map((await readJsonl<Verdict>(reviewPath(profile))).map((verdict) => [verdict.id, verdict]));
}

/** Show each drafted probe without a verdict and record the user's: accept, reject, edit the probe, or swap its kind. */
export async function review(profile: string) {
  const items = await readJsonl<Draft>(draftPath(profile));
  const judged = await verdicts(profile);
  const todo = items.filter((item) => !judged.has(item.id));
  const terminal = createInterface({ input: process.stdin, output: process.stdout });
  try {
    for (const [n, item] of todo.entries()) {
      let { kind, probe } = item;
      for (;;) {
        console.log(`\n[${judged.size + n + 1}/${items.length}] ${kind}   ${item.page}`);
        console.log(`Fact:   ${item.fact}`);
        for (const source of item.sources) console.log(`${source.ref.padEnd(7)} ${source.text.length > 500 ? `${source.text.slice(0, 500)}…` : source.text}`);
        console.log(kind === "preference" ? "Probe:  none; a preference is not tested. (a) agrees; (e) writes a probe and tests it." : `Probe:  ${probe}`);
        const key = (await terminal.question("(a)ccept  (r)eject  (e)dit probe  (k) swap explicit/implicit  (q)uit > ")).trim().toLowerCase();
        if (key === "q") return;
        if (key === "k" && kind !== "preference") kind = kind === "explicit" ? "implicit" : "explicit";
        else if (key === "e") {
          probe = (await terminal.question("New probe: ")).trim() || probe;
          if (kind === "preference" && probe) kind = "explicit";
        }
        else if (key === "a" || key === "r") {
          const verdict: Verdict = { id: item.id, verdict: key === "a" ? "accept" : "reject", ...(kind === item.kind ? {} : { kind }), ...(probe === item.probe ? {} : { probe }) };
          await appendFile(reviewPath(profile), `${JSON.stringify(verdict)}\n`, { mode: 0o600 });
          break;
        }
      }
    }
    console.log("\nEvery drafted probe has a verdict. Freeze the set with: memory-eval golden freeze <version>");
  } finally {
    terminal.close();
  }
}

/**
 * Write the accepted probes as `golden-v<version>.jsonl`, with its SHA-256 beside it. A version never changes: freezing
 * it again with the same content does nothing, and with other content fails.
 */
export async function freeze(profile: string, version: number) {
  const items = await readJsonl<Draft>(draftPath(profile));
  const judged = await verdicts(profile);
  const missing = items.filter((item) => !judged.has(item.id)).length;
  if (!items.length || missing) throw new Error(`${missing} of ${items.length} drafted probes have no verdict; finish with: memory-eval golden review`);
  const accepted = items.flatMap((item) => {
    const verdict = judged.get(item.id)!;
    const kind = verdict.kind ?? item.kind;
    if (verdict.verdict !== "accept" || kind === "preference") return [];
    const probe: Probe = { id: item.id, kind, probe: verdict.probe ?? item.probe, gold: item.gold, fact: item.fact, page: item.page, sources: item.sources };
    return [probe];
  });
  const text = `${accepted.map((probe) => JSON.stringify(probe)).join("\n")}\n`;
  const path = join(goldenDir(profile), `golden-v${version}.jsonl`);
  const existing = await stat(path).then(() => readFile(path, "utf8"), () => undefined);
  if (existing !== undefined && existing !== text) throw new Error(`${path} exists with other content. A frozen version never changes; freeze a new version.`);
  await writeAtomic(path, text, 0o400);
  await writeAtomic(`${path}.sha256`, `${sha256(text)}  golden-v${version}.jsonl\n`, 0o400);
  const byKind = (kind: Probe["kind"]) => accepted.filter((probe) => probe.kind === kind).length;
  // On the sampled probes, the judge's decision against the user's, who did not see it.
  const sample = (await readJsonl<Judgment>(judgmentPath(profile))).filter((judgment) => judgment.audit && judged.get(judgment.id)?.by === undefined);
  const agreed = sample.filter((judgment) => judged.get(judgment.id)!.verdict === judgment.decision).length;
  if (sample.length) console.log(`The judge agreed with the user on ${agreed} of ${sample.length} sampled probes; it decided ${[...judged.values()].filter((verdict) => verdict.by === "judge").length} alone.`);
  const preferences = items.filter((item) => judged.get(item.id)!.verdict === "accept" && (judged.get(item.id)!.kind ?? item.kind) === "preference").length;
  console.log(`${path}: ${accepted.length} probes (${byKind("explicit")} explicit, ${byKind("implicit")} implicit); ${preferences} preferences left out; ${items.length - accepted.length - preferences} rejected; sha256 ${sha256(text)}`);
}
