/**
 * Runs every case of cases.json through Finrod's chat with one OpenRouter model and records what happened, for a later
 * evaluation; it scores nothing. Each run gets a fresh conversation in a temporary data folder. Memory reads the user's
 * real Imladris, and nothing is copied to it. See docs/MODEL-EVAL.md.
 *
 *   node run.js MODEL [--runs N] [--cases ID,ID] [--cases-file FILE] [--out DIR] [--turn-timeout SECONDS]
 */
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { appendFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import type { AssistantMessage, Message, Usage } from "@earendil-works/pi-ai";
import type { ConversationId, Cursor, EntryId, EntryRecord } from "@earendil-works/pi-durable";
import { openThreads, type ChatMessage, type Threads } from "../../server/chat.js";
import type { Config } from "../../server/config.js";
import { Imladris } from "../../server/imladris.js";

type Case = { id: string; kind: "tool" | "vibes"; turns: string[]; expect: string; expectTools?: string[]; forbidTools?: string[] };
type Status = "ok" | "answer-error" | "infra-error" | "timeout";
type Turn = { user: string; answer: string; error?: string; sources?: ChatMessage["sources"]; tainted?: true; unseen?: string[]; latencyMs: number };
type ToolCall = { turn: number; id: string; name: string; arguments: unknown; isError?: boolean; result?: string };
type Request = { turn: number; responseId?: string; stopReason: string; durationMs?: number; usage: Usage; errorMessage?: string };
type RunRecord = {
  case: string;
  kind: Case["kind"];
  attempt: number;
  model: string;
  startedAt: string;
  status: Status;
  reason?: string;
  turns: Turn[];
  toolCalls: ToolCall[];
  requests: Request[];
  usage: { input: number; output: number; reasoning: number; cacheRead: number; cacheWrite: number; costUsd: number };
  transcript: string;
};

const POLL_MS = 500;
/** Errors of the services around the model, not of the model: a run that hit one is run again on resume. */
const INFRA_ERROR = /\b(?:429|5\d\d)\b|rate limit|overloaded|timed? ?out|ECONN|ENOTFOUND|fetch failed|socket hang up|Exa web_\w+ failed|Imladris answered/i;

function fail(message: string): never {
  console.error(message);
  process.exit(2);
}

const { values: options, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    runs: { type: "string", default: "3" },
    cases: { type: "string" },
    "cases-file": { type: "string", default: resolve(import.meta.dirname, "../../scripts/model-eval/cases.json") },
    out: { type: "string" },
    "turn-timeout": { type: "string", default: "600" },
  },
});
const [modelArgument] = positionals;
if (!modelArgument || positionals.length > 1) fail("Usage: run.sh MODEL [--runs N] [--cases ID,ID] [--cases-file FILE] [--out DIR] [--turn-timeout SECONDS]");
const model: string = modelArgument;
const runs = Number(options.runs);
if (!Number.isInteger(runs) || runs < 1 || runs > 20) fail(`--runs must be a whole number from 1 to 20; got "${options.runs}".`);
const turnTimeoutMs = Number(options["turn-timeout"]) * 1000;
if (!Number.isFinite(turnTimeoutMs) || turnTimeoutMs < 10_000) fail(`--turn-timeout must be at least 10 seconds; got "${options["turn-timeout"]}".`);

const env = Object.fromEntries(
  ["OPENROUTER_API_KEY", "FINROD_IMLADRIS_URL", "FINROD_IMLADRIS_TOKEN", "FINROD_IMLADRIS_LIBRARY_TOKEN"].map((name) => {
    const value = process.env[name];
    if (!value || value.startsWith("pass://")) fail(`${name} is not set. Run this through scripts/model-eval/run.sh, which reads it from Proton Pass.`);
    return [name, value];
  }),
) as { [name: string]: string };
const imladris = { url: env.FINROD_IMLADRIS_URL!, token: env.FINROD_IMLADRIS_TOKEN!, libraryToken: env.FINROD_IMLADRIS_LIBRARY_TOKEN! };

const CASES_FILE = resolve(options["cases-file"]);
const casesText = await readFile(CASES_FILE, "utf8").catch(() => fail(`Cannot read the cases file ${CASES_FILE}.`));
const allCases = parseCases(JSON.parse(casesText));
const chosen = options.cases?.split(",").map((id) => id.trim());
const unknown = chosen?.filter((id) => !allCases.some((item) => item.id === id)) ?? [];
if (unknown.length) fail(`Unknown case IDs: ${unknown.join(", ")}.`);
const cases = chosen ? allCases.filter((item) => chosen.includes(item.id)) : allCases;

await checkModel();
const out = resolve(options.out ?? join(".model-eval", "runs", `${new Date().toISOString().slice(0, 16).replace(/[:T]/g, "-")}-${model.replace(/[^a-z0-9.-]+/gi, "_")}`));
await mkdir(join(out, "transcripts"), { recursive: true, mode: 0o700 });
const resultsPath = join(out, "results.jsonl");
const logPath = join(out, "run.log");
const log = async (line: string) => {
  const stamped = `${new Date().toISOString()} ${line}`;
  console.log(stamped);
  await appendFile(logPath, `${stamped}\n`);
};

await writeMeta();
await preflight();
const done = await finishedRuns();
const todo = cases.flatMap((item) => Array.from({ length: runs }, (_, index) => ({ item, attempt: index + 1 }))).filter(({ item, attempt }) => !done.has(`${item.id}#${attempt}`));
await log(`Model ${model}: ${todo.length} runs to do, ${done.size} already recorded, results in ${out}`);
let failures = 0;
for (const [index, { item, attempt }] of todo.entries()) {
  const record = await runCase(item, attempt);
  await appendFile(resultsPath, `${JSON.stringify(record)}\n`);
  if (record.status !== "ok") failures++;
  const tools = record.toolCalls.map((call) => call.name).join(", ") || "none";
  const seconds = (record.turns.reduce((sum, turn) => sum + turn.latencyMs, 0) / 1000).toFixed(1);
  await log(`[${index + 1}/${todo.length}] ${item.id} #${attempt} ${record.status}${record.reason ? ` (${record.reason})` : ""} ${seconds}s $${record.usage.costUsd.toFixed(4)} tools: ${tools}`);
}
await log(`Finished: ${todo.length - failures} ok, ${failures} not ok. Run the same command with --out ${out} to retry infra errors and timeouts.`);
// Exa's MCP client and pi-durable can leave timers behind; the records are written, so nothing is lost.
process.exit(0);

function parseCases(value: unknown): Case[] {
  if (!Array.isArray(value) || !value.length) fail(`${CASES_FILE} must hold a non-empty JSON array of cases.`);
  const ids = new Set<string>();
  return value.map((raw, index) => {
    const item = raw as Partial<Case>;
    const where = `${CASES_FILE} case ${index + 1}`;
    if (typeof item.id !== "string" || !/^[a-z0-9-]{3,40}$/.test(item.id)) fail(`${where}: id must be 3-40 lowercase letters, digits, or hyphens.`);
    if (ids.has(item.id)) fail(`${where}: id "${item.id}" is used twice.`);
    ids.add(item.id);
    if (item.kind !== "tool" && item.kind !== "vibes") fail(`${where}: kind must be "tool" or "vibes".`);
    if (!Array.isArray(item.turns) || !item.turns.length || !item.turns.every((turn) => typeof turn === "string" && turn.trim())) fail(`${where}: turns must be a non-empty array of messages.`);
    if (typeof item.expect !== "string" || !item.expect.trim()) fail(`${where}: expect must say what a good answer does.`);
    for (const key of ["expectTools", "forbidTools"] as const) {
      const tools = item[key];
      if (tools !== undefined && (!Array.isArray(tools) || !tools.every((tool) => typeof tool === "string"))) fail(`${where}: ${key} must be an array of tool names.`);
    }
    return item as Case;
  });
}

async function writeMeta() {
  const metaPath = join(out, "meta.json");
  const existing = await readFile(metaPath, "utf8").then((text) => JSON.parse(text) as { model: string; casesSha256: string }, () => undefined);
  const casesSha256 = createHash("sha256").update(casesText).digest("hex");
  if (existing) {
    if (existing.model !== model) fail(`${out} holds runs of ${existing.model}, not ${model}. Choose another --out.`);
    if (existing.casesSha256 !== casesSha256) fail(`cases.json changed since ${out} was started. Start a new --out so the runs stay comparable.`);
    return;
  }
  const git = (...args: string[]) => execFileSync("git", args, { encoding: "utf8" }).trim();
  await writeFile(
    metaPath,
    `${JSON.stringify({ model, runs, startedAt: new Date().toISOString(), commit: git("rev-parse", "HEAD"), dirty: git("status", "--porcelain") !== "", casesSha256, node: process.version, turnTimeoutMs }, null, 2)}\n`,
  );
}

/** Finrod must know the model, or every run would fail the same way; its own startup check says why. */
async function checkModel() {
  const dataDir = await mkdtemp(join(tmpdir(), "finrod-eval-"));
  try {
    await (await openThreads({ port: 0, dataDir, profile: "eval", model, gatewayToken: "0".repeat(32) })).threads.close();
  } catch (error) {
    fail(error instanceof Error ? error.message : String(error));
  } finally {
    await rm(dataDir, { recursive: true, force: true });
  }
}

/** Imladris must answer both tokens before any run, or every memory case would fail for the same reason. */
async function preflight() {
  for (const [name, token] of [["Finrod's token", imladris.token], ["the library token", imladris.libraryToken]] as const) {
    try {
      await new Imladris(imladris.url, token).sql("SELECT count(*) FROM latest");
    } catch (error) {
      fail(`Imladris at ${imladris.url} did not answer a query with ${name}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
}

/** Runs already recorded with a result to keep; the last record of a run wins. */
async function finishedRuns(): Promise<Set<string>> {
  const text = await readFile(resultsPath, "utf8").catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return "";
    throw error;
  });
  const last = new Map<string, Status>();
  for (const line of text.split("\n").filter(Boolean)) {
    const record = JSON.parse(line) as Pick<RunRecord, "case" | "attempt" | "status">;
    last.set(`${record.case}#${record.attempt}`, record.status);
  }
  return new Set([...last].filter(([, status]) => status === "ok" || status === "answer-error").map(([key]) => key));
}

async function runCase(item: Case, attempt: number): Promise<RunRecord> {
  const dataDir = await mkdtemp(join(tmpdir(), "finrod-eval-"));
  const config: Config = { port: 0, dataDir, profile: "eval", model, gatewayToken: "0".repeat(32), imladris };
  const startedAt = new Date().toISOString();
  const turns: Turn[] = [];
  let status: Status = "ok";
  let reason: string | undefined;
  const { threads } = await openThreads(config);
  try {
    const id = await threads.stream();
    for (const [index, text] of item.turns.entries()) {
      const started = Date.now();
      await threads.send(id, text, `${item.id}-${attempt}-${index}`.slice(-64).padStart(8, "0"));
      const answer = await answered(threads, id, started);
      const latencyMs = Date.now() - started;
      if (!answer) {
        status = "timeout";
        reason = `turn ${index + 1} had no answer after ${turnTimeoutMs / 1000} s`;
        turns.push({ user: text, answer: "", latencyMs });
        break;
      }
      turns.push({
        user: text,
        answer: answer.text,
        latencyMs,
        ...(answer.error ? { error: answer.error } : {}),
        ...(answer.sources ? { sources: answer.sources } : {}),
        ...(answer.tainted ? { tainted: answer.tainted } : {}),
        ...(answer.unseen ? { unseen: answer.unseen } : {}),
      });
      if (answer.error) {
        status = INFRA_ERROR.test(answer.error) ? "infra-error" : "answer-error";
        reason = `turn ${index + 1}: ${answer.error.slice(0, 300)}`;
        break;
      }
    }
    const entries = await allEntries(threads, id);
    const transcript = join("transcripts", `${item.id}-${attempt}.json`);
    await writeFile(join(out, transcript), `${JSON.stringify(entries, null, 1)}\n`, { mode: 0o600 });
    const { toolCalls, requests } = readEntries(entries);
    const brokenTool = toolCalls.find((call) => call.isError && INFRA_ERROR.test(call.result ?? ""));
    if (status === "ok" && brokenTool) {
      status = "infra-error";
      reason = `${brokenTool.name}: ${(brokenTool.result ?? "").slice(0, 300)}`;
    }
    const usage = { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0, costUsd: 0 };
    for (const request of requests) {
      usage.input += request.usage.input;
      usage.output += request.usage.output;
      usage.reasoning += request.usage.reasoning ?? 0;
      usage.cacheRead += request.usage.cacheRead;
      usage.cacheWrite += request.usage.cacheWrite;
      usage.costUsd += request.usage.cost.total;
    }
    return { case: item.id, kind: item.kind, attempt, model, startedAt, status, ...(reason ? { reason } : {}), turns, toolCalls, requests, usage, transcript };
  } finally {
    await threads.close();
    await rm(dataDir, { recursive: true, force: true });
  }
}

/** The answer to the latest user message once Finrod is idle again, or undefined after the turn timeout. */
async function answered(threads: Threads, id: number, started: number): Promise<ChatMessage | undefined> {
  let sawBusy = false;
  while (Date.now() - started < turnTimeoutMs) {
    const { messages, busy } = await threads.activity(id);
    sawBusy ||= busy;
    const lastUser = messages.findLastIndex((message) => message.role === "user");
    const answer = messages.slice(lastUser + 1).findLast((message) => message.role === "assistant");
    if (!busy && (answer || sawBusy)) return answer ?? { id: 0, role: "assistant", at: Date.now(), text: "", error: "Finrod went idle without an answer." };
    await new Promise((settle) => setTimeout(settle, POLL_MS));
  }
  return undefined;
}

async function allEntries(threads: Threads, id: number): Promise<EntryRecord[]> {
  const conversation = await threads.harness.conversation(id as ConversationId, context);
  if (!conversation) throw new Error(`Conversation ${id} is missing.`);
  const entries: EntryRecord[] = [];
  for (let cursor: Cursor | undefined; ; ) {
    const page = await conversation.entries({ minEntryId: 1 as EntryId, order: "ascending" }, 200, cursor, context);
    entries.push(...page.items);
    if (!page.next) return entries;
    cursor = page.next;
  }
}

/** Tool calls with their results, and the model requests with their usage, numbered by the user turn they answer. */
function readEntries(entries: EntryRecord[]): { toolCalls: ToolCall[]; requests: Request[] } {
  const toolCalls: ToolCall[] = [];
  const requests: Request[] = [];
  let turn = 0;
  for (const entry of entries) {
    const message = entry.model?.[0] as Message | undefined;
    if (entry.kind === "pi.user" || entry.kind === "finrod.message") turn++;
    if (message?.role === "assistant") {
      const assistant = message as AssistantMessage;
      requests.push({
        turn,
        stopReason: assistant.stopReason,
        usage: assistant.usage,
        ...(assistant.responseId ? { responseId: assistant.responseId } : {}),
        ...(assistant.durationMs === undefined ? {} : { durationMs: assistant.durationMs }),
        ...(assistant.errorMessage ? { errorMessage: assistant.errorMessage } : {}),
      });
      for (const part of assistant.content) {
        if (part.type === "toolCall") toolCalls.push({ turn, id: part.id, name: part.name, arguments: part.arguments });
      }
    } else if (message?.role === "toolResult") {
      const call = toolCalls.find((candidate) => candidate.id === message.toolCallId);
      const result = message.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n");
      if (call) Object.assign(call, { result, ...(message.isError ? { isError: true } : {}) });
      else toolCalls.push({ turn, id: message.toolCallId, name: message.toolName, arguments: undefined, result, ...(message.isError ? { isError: true } : {}) });
    }
  }
  return { toolCalls, requests };
}
