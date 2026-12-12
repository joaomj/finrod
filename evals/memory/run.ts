import { mkdir, readFile, writeFile, appendFile } from "node:fs/promises";
import { join } from "node:path";
import type { AssistantMessage, Message, Tool } from "@earendil-works/pi-ai";
import type { ToolRegistration } from "@earendil-works/pi-durable";
import { noteFor, type ChatMessage } from "../../server/chat.js";
import compactedPrompt from "../../server/prompts/compacted.md";
import finrodPrompt from "../../server/prompts/finrod.md";
import { clock } from "../../server/clock.js";
import type { Imladris } from "../../server/imladris.js";
import { remembering } from "../../server/memory.js";
import { research } from "../../server/research.js";
import { evalDir, loadStream, readJsonl, refsOf, sha256, writeAtomic, type Probe, type Ref } from "./data.js";
import { charged, checked, openRouter, pool, spendable } from "./models.js";
import { MEMORY_TOOLS, summarize, type RunEvent } from "./metrics.js";

declare const __COMMIT__: string;
/** Model requests per probe; enough to query, read around a result, and answer. */
const MAX_STEPS = 4;
const WEB_STUB = "Web results are not part of this test.";
/** A user message after a longer pause than this starts a new session for `--context session`. */
const SESSION_GAP_MS = 3 * 3600_000;
/** pi-durable's wrapper around a compaction summary, in which Finrod puts `compacted.md`. */
const COMPACTED = (first: number) => `The conversation history before this point was compacted into the following summary:\n\n<summary>\n${compactedPrompt.trim().replaceAll("{{first}}", String(first))}\n</summary>`;

/** Finrod's chat as the model sees it: its instructions, and its tools with the web stubbed out. */
type Setup = { instructions: string; tools: ToolRegistration[] };

/** The tools an extension offers. */
const toolsOf = (extension: { tools?: readonly unknown[] | undefined }) => (extension.tools ?? []) as ToolRegistration[];

/**
 * The tools Finrod offers, so the model chooses among the same ones as in the chat. `memory` and `library` query the
 * live Imladris; the web tools answer with a stub, and `web_fetch` never asks what the conversation has seen.
 */
function setup(memory: Imladris, library: Imladris | undefined): Setup {
  const web = toolsOf(research(undefined, async () => ({ seen: new Set(), before: 0 }))).map((tool) => ({ ...tool, execute: async () => ({ output: [{ type: "text" as const, text: WEB_STUB }] }) }) as ToolRegistration);
  return { instructions: finrodPrompt.trim(), tools: [...web, ...toolsOf(remembering(memory, library)), ...toolsOf(clock())] };
}

/** One probe: the model's requests and the tools it called, until it answers or MAX_STEPS. */
async function probeRun(models: Awaited<ReturnType<typeof openRouter>>["models"], model: Parameters<typeof models.completeSimple>[0], chat: Setup, probe: Probe, ids: ReadonlyMap<number, Ref>, repeat: number, history: Message[], reminder: boolean): Promise<RunEvent> {
  const event: RunEvent = { probe: probe.id, kind: probe.kind, gold: probe.gold, repeat, steps: [] };
  const tools: Tool[] = chat.tools.map(({ name, description, parameters }) => ({ name, description, parameters }));
  const messages: Message[] = [...history, { role: "user", content: [{ type: "text", text: probe.probe }, { type: "text", text: noteFor(reminder) }], timestamp: Date.now() }];
  try {
    for (let step = 0; step < MAX_STEPS; step++) {
      const started = Date.now();
      const answer: AssistantMessage = checked(await models.completeSimple(model, { systemPrompt: chat.instructions, messages, tools }, { temperature: 0, maxTokens: 8000 }), `Probe ${probe.id}`);
      messages.push(answer);
      const calls = answer.content.flatMap((part) => (part.type === "toolCall" ? [part] : []));
      const record: RunEvent["steps"][number] = { ms: Date.now() - started, stopReason: answer.stopReason, input: answer.usage.input, cacheRead: answer.usage.cacheRead, output: answer.usage.output, ...(await charged(answer)), listCost: answer.usage.cost.total, calls: [] };
      event.steps.push(record);
      for (const call of calls) {
        const tool = chat.tools.find((candidate) => candidate.name === call.name);
        let text: string;
        let isError = false;
        try {
          if (!tool) throw new Error(`There is no tool ${call.name}.`);
          const result = await tool.execute(call.arguments as never, undefined as never, {} as never);
          text = (result.output ?? []).flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n");
        } catch (error) {
          // The model sees a failed call as the chat would show it; the event keeps it too.
          text = error instanceof Error ? error.message : String(error);
          isError = true;
        }
        record.calls.push({ name: call.name, args: call.arguments, ...(MEMORY_TOOLS.has(call.name) && !isError ? { refs: refsOf(text, probe, ids) } : {}), ...(isError ? { error: text } : {}) });
        messages.push({ role: "toolResult", toolCallId: call.id, toolName: call.name, content: [{ type: "text", text }], isError, timestamp: Date.now() });
      }
      if (!calls.length) {
        event.reply = answer.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n");
        break;
      }
    }
  } catch (error) {
    event.error = error instanceof Error ? error.message : String(error);
    // A refused key (spend limit, bad key) fails every probe that follows; stop the run instead of recording them all.
    if (/failed: 40[123]\b/.test(event.error)) throw new Error(`OpenRouter refused the key, so the run stops: ${event.error}`, { cause: error });
  }
  return event;
}

/**
 * Imladris's row IDs of the probes' cited messages, so a result that names a row only by `id` is scored too. Finrod
 * copies the stream as source `finrod` and the ChatGPT import as `chatgpt`, each with the message number as `source_id`.
 * A cited message Imladris lacks fails the run: every probe citing it would count as a miss.
 */
async function goldIds(memory: Imladris, probes: Probe[]): Promise<Map<number, Ref>> {
  const refs = [...new Set(probes.flatMap((probe) => probe.gold))];
  const wanted = refs.map((ref): [string, string] => (ref.startsWith("#c") ? ["chatgpt", ref.slice(2)] : ["finrod", ref.slice(1)]));
  const ids = new Map<number, Ref>();
  // Batches keep each query's parameters well under SQLite's limit.
  for (let start = 0; start < wanted.length; start += 200) {
    const batch = wanted.slice(start, start + 200);
    const rows = await memory.sql(`SELECT id, source, source_id FROM items WHERE ${batch.map(() => "(source = ? AND source_id = ?)").join(" OR ")}`, batch.flat());
    for (const [id, source, sourceId] of rows as [number, string, string][]) ids.set(id, source === "chatgpt" ? `#c${sourceId}` : `#${sourceId}`);
  }
  const found = new Set(ids.values());
  const missing = refs.filter((ref) => !found.has(ref));
  if (missing.length) throw new Error(`Imladris lacks ${missing.length} of the ${refs.length} cited messages, such as ${missing.slice(0, 5).join(", ")}; Finrod copies its messages there at start.`);
  return ids;
}

/** Probes in the smoke test before a full run. */
const SMOKE_PROBES = 4;
/** The full run's projected cost is raised by this share before it is compared with what the key has left. */
const COST_MARGIN = 1.2;

/**
 * Before the full run spends anything, run a few probes and stop if one fails, or if the full run's projected cost
 * exceeds what the eval may still spend. The smoke runs go to `smoke.jsonl` and count toward no metric.
 */
async function preflight(dir: string, probes: Probe[], jobs: number, runOne: (probe: Probe) => Promise<RunEvent>) {
  const smoke = await pool(probes.slice(0, SMOKE_PROBES), 8, runOne);
  await writeAtomic(join(dir, "smoke.jsonl"), `${smoke.map((event) => JSON.stringify(event)).join("\n")}\n`);
  const failed = smoke.filter((event) => event.error);
  if (failed.length) throw new Error(`${failed.length} of ${smoke.length} smoke runs failed, so the full run does not start. First: ${failed[0]!.error}`);
  const perRun = smoke.reduce((sum, event) => sum + costOf(event), 0) / smoke.length;
  const projected = perRun * jobs * COST_MARGIN;
  const { key, account } = await spendable();
  const limits = [key === undefined ? "the key has no limit" : `$${key.toFixed(2)} left on the key`, account === undefined ? "account balance unknown without OPENROUTER_MANAGEMENT_KEY" : `$${account.toFixed(2)} in the account`];
  console.error(`Smoke test: ${smoke.length} runs passed, charged $${(perRun * smoke.length).toFixed(4)}. Full run: ${jobs} runs, projected $${projected.toFixed(2)} with a ${Math.round((COST_MARGIN - 1) * 100)}% margin; ${limits.join(", ")}.`);
  const left = Math.min(key ?? Infinity, account ?? Infinity);
  if (projected > left) throw new Error(`The full run's projected $${projected.toFixed(2)} exceeds the $${left.toFixed(2)} the eval may still spend. Add credit, raise the key's limit, or run fewer probes with --limit.`);
}

const costOf = (event: RunEvent) => event.steps.reduce((sum, step) => sum + step.cost, 0);

/**
 * `context` is how many newest stream messages go before each probe: `Infinity` sends the whole stream, `"session"` the
 * messages since the last pause of SESSION_GAP_MS, and `{ tokens }` the newest messages up to that many tokens, at four
 * characters a token, as Finrod keeps after compaction. `note` puts the compaction note before them, as the chat shows it
 * once older messages left the context; `reminder` asks the note beside each probe to call memory, as Finrod's does.
 * `kind` keeps one kind of probe. `limit` takes the first probes in ID order, which, since IDs are hashes, is a stable
 * sample of the set.
 */
export type RunOptions = { golden: string; snapshot: string; model: string; repeats: number; limit?: number; concurrency: number; context: number | "session" | { tokens: number }; note: boolean; reminder: boolean; kind?: Probe["kind"]; memory: Imladris; library: Imladris | undefined };

/**
 * The newest `count` messages of the stream as the chat model would see them before a new message, starting with the
 * user and ending with Finrod. In the chat the model answers inside a long conversation, and what it did there shapes
 * what it does next; a probe alone in an empty conversation can overstate how often it searches.
 */
function historyOf(stream: ChatMessage[], count: number | "session" | { tokens: number }): ChatMessage[] {
  if (typeof count === "object") {
    let chars = 0;
    const from = stream.findLastIndex((message) => (chars += message.text.length) > count.tokens * 4);
    return historyOf(stream.slice(from + 1), Infinity);
  }
  const start = count === "session" ? stream.findLastIndex((message, n) => n > 0 && message.role === "user" && message.at - stream[n - 1]!.at > SESSION_GAP_MS) : 0;
  // slice(-0) would be the whole stream.
  const recent = count === "session" ? stream.slice(Math.max(start, 0)) : count === 0 ? [] : stream.slice(-count);
  while (recent[0] && recent[0].role !== "user") recent.shift();
  while (recent.at(-1) && recent.at(-1)!.role !== "assistant") recent.pop();
  return recent;
}

function asMessages(history: ChatMessage[]): Message[] {
  return history.map((message): Message =>
    message.role === "user"
      ? { role: "user", content: message.text, timestamp: message.at }
      : { role: "assistant", content: [{ type: "text", text: message.text }], api: "openai-completions", provider: "openrouter", model: "history", usage: NO_USAGE, stopReason: "stop", timestamp: message.at },
  );
}
const NO_USAGE = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };

/**
 * Replay the golden probes, `repeats` times, outside Finrod: its database and chat are never touched, and Imladris is
 * only read. Writes `config.json`, `events.jsonl` with every request and tool call, and `metrics.json` and `summary.txt`.
 */
export async function run(profile: string, options: RunOptions) {
  const goldenText = await readFile(options.golden, "utf8");
  const probes = (await readJsonl<Probe>(options.golden)).filter((probe) => !options.kind || probe.kind === options.kind).sort((a, b) => a.id.localeCompare(b.id)).slice(0, options.limit);
  const context = options.context === Infinity ? ("all" as const) : typeof options.context === "object" ? `${options.context.tokens}tokens` : options.context;
  const commit = typeof __COMMIT__ === "string" ? __COMMIT__ : "unknown";
  const id = `${new Date().toISOString().slice(0, 19).replace(/[:T]/g, "")}-${commit}-${options.model.replace(/\W+/g, "-")}-context${context}${options.note ? "-note" : ""}${options.reminder ? "-reminder" : ""}${options.kind ? `-${options.kind}` : ""}`;
  const ids = await goldIds(options.memory, probes);
  const dir = join(evalDir(profile), "runs", id);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const chat = setup(options.memory, options.library);
  const { models, byId } = await openRouter([options.model]);
  const config = {
    id,
    commit,
    node: process.version,
    model: options.model,
    temperature: 0,
    maxSteps: MAX_STEPS,
    repeats: options.repeats,
    context,
    note: options.note,
    reminder: options.reminder,
    kind: options.kind ?? "all",
    snapshot: options.snapshot,
    golden: { path: options.golden, sha256: sha256(goldenText), probes: probes.length },
    instructionsSha256: sha256(chat.instructions),
    tools: chat.tools.map((tool) => tool.name),
  };
  await writeAtomic(join(dir, "config.json"), JSON.stringify(config, null, 2));
  await writeAtomic(join(dir, "instructions.md"), chat.instructions);

  const history = historyOf(await loadStream(profile, options.snapshot), options.context);
  const inHistory = new Set(history.map((message) => `#${message.id}`));
  const before: Message[] = [...(options.note && history[0] ? [{ role: "user" as const, content: [{ type: "text" as const, text: COMPACTED(history[0].id) }], timestamp: history[0].at }] : []), ...asMessages(history)];
  const runOne = (probe: Probe, repeat: number) => probeRun(models, byId.get(options.model)!, chat, probe, ids, repeat, before, options.reminder);
  const jobs = probes.flatMap((probe) => Array.from({ length: options.repeats }, (_, repeat) => ({ probe, repeat })));
  await preflight(dir, probes, jobs.length, (probe) => runOne(probe, 0));
  let finished = 0;
  const events = await pool(jobs, options.concurrency, async ({ probe, repeat }) => {
    const event = await runOne(probe, repeat);
    if (probe.gold.some((ref) => inHistory.has(ref))) event.goldInContext = true;
    await appendFile(join(dir, "events.jsonl"), `${JSON.stringify(event)}\n`, { mode: 0o600 });
    if (++finished % 25 === 0 || finished === jobs.length) console.error(`${finished}/${jobs.length} probe runs`);
    return event;
  });
  const summary = summarize(config, events);
  const metrics = { ...summary.metrics, "charged USD": events.reduce((sum, event) => sum + costOf(event), 0) };
  const text = `${summary.text}\nOpenRouter charged $${metrics["charged USD"].toFixed(4)} for the full run.\n`;
  await writeAtomic(join(dir, "metrics.json"), JSON.stringify(metrics, null, 2));
  await writeFile(join(dir, "summary.txt"), text, { mode: 0o600 });
  console.log(text);
  console.log(`Run folder: ${dir}`);
}
