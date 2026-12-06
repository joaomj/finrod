import { mkdir, readFile, rm, writeFile, appendFile } from "node:fs/promises";
import { join } from "node:path";
import type { AssistantMessage, Message, Tool } from "@earendil-works/pi-ai";
import type { ToolRegistration } from "@earendil-works/pi-durable";
import { instructionsFor, LANGUAGE_NOTE, MEMORY_NOTE, type ChatMessage } from "../../server/chat.js";
import compactedPrompt from "../../server/prompts/compacted.md";
import { ChatGPT } from "../../server/chatgpt.js";
import { clock } from "../../server/clock.js";
import { research } from "../../server/research.js";
import { Search, searching } from "../../server/search.js";
import { Wiki, wikiTools } from "../../server/wiki.js";
import finrodPrompt from "../../server/prompts/finrod.md";
import { evalDir, loadStream, readJsonl, refsOf, sha256, snapshotDir, writeAtomic, type Probe, type Ref } from "./data.js";
import { charged, checked, openRouter, pool, spendable } from "./models.js";
import { summarize, type RunEvent } from "./metrics.js";
import pullPrompt from "./prompts/pull.md";

declare const __COMMIT__: string;
const MEMORY_TOOLS = new Set(["search", "read_messages", "read_chatgpt", "read_page"]);
/** Model requests per probe; enough to search, read around a result, and answer. */
const MAX_STEPS = 4;
const WEB_STUB = "Web results are not part of this test.";
/** A user message after a longer pause than this starts a new session for `--context session`. */
const SESSION_GAP_MS = 3 * 3600_000;
/** pi-durable's wrapper around a compaction summary, in which Finrod puts `compacted.md`. */
const COMPACTED = (first: number) => `The conversation history before this point was compacted into the following summary:\n\n<summary>\n${compactedPrompt.trim().replaceAll("{{first}}", String(first))}\n</summary>`;


/**
 * One way of giving the chat its memory. `push` is Finrod today: the core page and the index in every prompt, and pages
 * in search. `pull` has no wiki: the model has only the log, through search.
 */
type Arm = { name: string; instructions: string; tools: ToolRegistration[]; search: Search };

/** The tools an extension offers. */
const toolsOf = (extension: { tools?: readonly unknown[] | undefined }) => (extension.tools ?? []) as ToolRegistration[];
const NO_WIKI = { index: async () => new Map<string, string>(), read: async () => undefined };

async function arms(names: string[], profile: string, snapshot: string, work: string): Promise<Arm[]> {
  const stream = await loadStream(profile, snapshot);
  const chatgpt = ChatGPT.open(join(profile, "chatgpt", "chatgpt.sqlite"));
  const wiki = new Wiki(join(snapshotDir(profile, snapshot), "wiki"), join(work, "no-changes"));
  const [rules, memory] = finrodPrompt.trim().split("\nMemory:\n");
  if (!rules || !memory) throw new Error("server/prompts/finrod.md has no \"Memory:\" section for the pull arm to replace.");
  // Web tools are offered, so the model chooses among the same tools as in the chat, but their results are stubbed.
  const web = toolsOf(research(undefined)).map((tool) => ({ ...tool, execute: async () => ({ output: [{ type: "text" as const, text: WEB_STUB }] }) }) as ToolRegistration);
  const all: Record<string, () => Promise<Arm>> = {
    push: async () => {
      const search = new Search(join(work, "index-push.sqlite"), wiki, async () => stream, chatgpt);
      const reading = wikiTools(wiki, { stream: async () => new Map(), chatgpt: () => undefined }).reading;
      return { name: "push", instructions: await instructionsFor(wiki, undefined), tools: [...web, ...toolsOf(searching(search)), ...toolsOf(reading), ...toolsOf(clock())], search };
    },
    pull: async () => {
      const search = new Search(join(work, "index-pull.sqlite"), NO_WIKI, async () => stream, chatgpt);
      return { name: "pull", instructions: `${rules}\n\n${pullPrompt.trim()}`, tools: [...web, ...toolsOf(searching(search)), ...toolsOf(clock())], search };
    },
  };
  return Promise.all(names.map((name) => {
    const make = all[name];
    if (!make) throw new Error(`Unknown arm "${name}"; the arms are ${Object.keys(all).join(", ")}.`);
    return make();
  }));
}

/** One probe through one arm: the model's requests and the tools it called, until it answers or MAX_STEPS. */
async function probeRun(models: Awaited<ReturnType<typeof openRouter>>["models"], model: Parameters<typeof models.completeSimple>[0], arm: Arm, probe: Probe, repeat: number, history: Message[], reminder: boolean): Promise<RunEvent> {
  const event: RunEvent = { arm: arm.name, probe: probe.id, kind: probe.kind, gold: probe.gold, page: probe.page, repeat, steps: [] };
  const tools: Tool[] = arm.tools.map(({ name, description, parameters }) => ({ name, description, parameters }));
  const messages: Message[] = [...history, { role: "user", content: [{ type: "text", text: probe.probe }, { type: "text", text: LANGUAGE_NOTE }, ...(reminder ? [{ type: "text" as const, text: MEMORY_NOTE }] : [])], timestamp: Date.now() }];
  try {
    for (let step = 0; step < MAX_STEPS; step++) {
      const started = Date.now();
      const answer: AssistantMessage = checked(await models.completeSimple(model, { systemPrompt: arm.instructions, messages, tools }, { temperature: 0, maxTokens: 8000 }), `Probe ${probe.id}`);
      messages.push(answer);
      const calls = answer.content.flatMap((part) => (part.type === "toolCall" ? [part] : []));
      const record: RunEvent["steps"][number] = { ms: Date.now() - started, stopReason: answer.stopReason, input: answer.usage.input, cacheRead: answer.usage.cacheRead, output: answer.usage.output, ...(await charged(answer)), listCost: answer.usage.cost.total, calls: [] };
      event.steps.push(record);
      for (const call of calls) {
        const tool = arm.tools.find((candidate) => candidate.name === call.name);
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
        record.calls.push({ name: call.name, args: call.arguments, ...(MEMORY_TOOLS.has(call.name) && !isError ? { refs: refsOf(text) } : {}), ...(isError ? { error: text } : {}) });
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

/** Probes per arm in the smoke test before a full run. */
const SMOKE_PROBES = 4;
/** The full run's projected cost is raised by this share before it is compared with what the key has left. */
const COST_MARGIN = 1.2;

/**
 * Before the full run spends anything, run a few probes through each arm and stop if one fails, or if the full run's
 * projected cost exceeds what the eval may still spend. The smoke runs go to `smoke.jsonl` and count toward no metric.
 */
async function preflight(dir: string, arms: Arm[], probes: Probe[], jobs: number, runOne: (arm: Arm, probe: Probe) => Promise<RunEvent>) {
  const smoke = await pool(arms.flatMap((arm) => probes.slice(0, SMOKE_PROBES).map((probe) => ({ arm, probe }))), 8, ({ arm, probe }) => runOne(arm, probe));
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
 * once older messages left the context; `reminder` puts MEMORY_NOTE beside each probe, as Finrod does. `kind` keeps one kind of probe. `limit` takes the first
 * probes in ID order, which, since IDs are hashes, is a stable sample of the set.
 */
export type RunOptions = { golden: string; snapshot: string; arms: string[]; model: string; repeats: number; limit?: number; concurrency: number; context: number | "session" | { tokens: number }; note: boolean; reminder: boolean; kind?: Probe["kind"] };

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
 * Replay the golden probes through each arm, `repeats` times, outside Finrod: its database and chat are never touched.
 * Writes `config.json`, `events.jsonl` with every request and tool call, `baseline.jsonl` with the probe itself as the
 * search query, and `metrics.json` and `summary.txt`.
 */
export async function run(profile: string, options: RunOptions) {
  const goldenText = await readFile(options.golden, "utf8");
  const probes = (await readJsonl<Probe>(options.golden)).filter((probe) => !options.kind || probe.kind === options.kind).sort((a, b) => a.id.localeCompare(b.id)).slice(0, options.limit);
  const context = options.context === Infinity ? ("all" as const) : typeof options.context === "object" ? `${options.context.tokens}tokens` : options.context;
  const commit = typeof __COMMIT__ === "string" ? __COMMIT__ : "unknown";
  const id = `${new Date().toISOString().slice(0, 19).replace(/[:T]/g, "")}-${commit}-${options.model.replace(/\W+/g, "-")}-context${context}${options.note ? "-note" : ""}${options.reminder ? "-reminder" : ""}${options.kind ? `-${options.kind}` : ""}`;
  const dir = join(evalDir(profile), "runs", id);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const chosen = await arms(options.arms, profile, options.snapshot, dir);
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
    arms: chosen.map((arm) => ({ name: arm.name, instructionsSha256: sha256(arm.instructions), tools: arm.tools.map((tool) => tool.name) })),
  };
  await writeAtomic(join(dir, "config.json"), JSON.stringify(config, null, 2));
  for (const arm of chosen) await writeAtomic(join(dir, `instructions-${arm.name}.md`), arm.instructions);

  // The probe text as the query, with no model: what search finds when the server, not the model, writes the query.
  const pull = chosen.find((arm) => arm.name === "pull") ?? chosen[0]!;
  const baseline = await Promise.all(probes.map(async (probe) => ({ probe: probe.id, kind: probe.kind, gold: probe.gold, refs: refsOf(await pull.search.find(probe.probe, 10)) })));
  await writeAtomic(join(dir, "baseline.jsonl"), `${baseline.map((line) => JSON.stringify(line)).join("\n")}\n`);

  const history = historyOf(await loadStream(profile, options.snapshot), options.context);
  const inHistory = new Set(history.map((message) => `#${message.id}`));
  const before: Message[] = [...(options.note && history[0] ? [{ role: "user" as const, content: [{ type: "text" as const, text: COMPACTED(history[0].id) }], timestamp: history[0].at }] : []), ...asMessages(history)];
  const jobs = chosen.flatMap((arm) => probes.flatMap((probe) => Array.from({ length: options.repeats }, (_, repeat) => ({ arm, probe, repeat }))));
  await preflight(dir, chosen, probes, jobs.length, async (arm, probe) => probeRun(models, byId.get(options.model)!, arm, probe, 0, before, options.reminder));
  let finished = 0;
  const events = await pool(jobs, options.concurrency, async ({ arm, probe, repeat }) => {
    const event = await probeRun(models, byId.get(options.model)!, arm, probe, repeat, before, options.reminder);
    if (probe.gold.some((ref) => inHistory.has(ref))) event.goldInContext = true;
    await appendFile(join(dir, "events.jsonl"), `${JSON.stringify(event)}\n`, { mode: 0o600 });
    if (++finished % 25 === 0 || finished === jobs.length) console.error(`${finished}/${jobs.length} probe runs`);
    return event;
  });
  const summary = summarize(config, events, baseline as { probe: string; kind: Probe["kind"]; gold: Ref[]; refs: Ref[] }[]);
  const metrics = { ...summary.metrics, "charged USD": events.reduce((sum, event) => sum + costOf(event), 0) };
  const text = `${summary.text}\nOpenRouter charged $${metrics["charged USD"].toFixed(4)} for the full run.\n`;
  await writeAtomic(join(dir, "metrics.json"), JSON.stringify(metrics, null, 2));
  await writeFile(join(dir, "summary.txt"), text, { mode: 0o600 });
  // The search indexes are derived from the snapshot and rebuild from it.
  for (const arm of chosen) await rm(join(dir, `index-${arm.name}.sqlite`), { force: true });
  console.log(text);
  console.log(`Run folder: ${dir}`);
}
