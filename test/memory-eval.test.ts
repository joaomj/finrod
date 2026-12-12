import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { IMLADRIS_LIBRARY_TOKEN, IMLADRIS_TOKEN, stubImladris } from "./finrod.ts";

const DENTIST = "minha dentista é a Dra. Paula, no centro";
const STREAM = [
  { id: 1, role: "user", at: 1, text: "bom dia" },
  { id: 2, role: "user", at: 2, text: DENTIST },
  { id: 3, role: "assistant", at: 3, text: "Anotado." },
  { id: 4, role: "user", at: 4, text: "até amanhã" },
  // A new session: more than 3 hours after the message before.
  { id: 5, role: "user", at: 5 * 3600_000, text: "voltei" },
  { id: 6, role: "assistant", at: 5 * 3600_000 + 1, text: "Oi de novo." },
];
const at = (ms: number) => new Date(ms).toISOString();

/** Imladris holding the stream as Finrod copies it, and a post by a stranger that only the library token reads. */
async function imladrisWithStream() {
  const imladris = await stubImladris();
  for (const message of STREAM) imladris.items.push({ source: "finrod", source_id: String(message.id), author: message.role === "user" ? "me" : "finrod", at: at(message.at), thread: "1", text: message.text });
  imladris.items.push({ source: "x", source_id: "900", author: "other", at: at(7), text: "Dentists hate this trick" });
  return imladris;
}

/** A profile with a snapshot of the stream, and the probes written as a golden set. */
async function profileWith(probes: { id: string; kind: string; probe: string }[]) {
  const profile = await mkdtemp(join(tmpdir(), "finrod-memory-eval-"));
  const snapshot = join(profile, "evals", "memory", "snapshots", "test");
  await mkdir(snapshot, { recursive: true });
  await writeFile(join(snapshot, "stream.jsonl"), STREAM.map((message) => JSON.stringify(message)).join("\n"));
  const golden = join(profile, "golden.jsonl");
  await writeFile(golden, probes.map((probe) => JSON.stringify({ ...probe, gold: ["#2"], fact: "The user's dentist is Dra. Paula", sources: [{ ref: "#2", text: DENTIST }] })).join("\n"));
  return { profile, golden };
}

/** The eval as a child process, so this process's stand-in Imladris keeps answering while it runs. */
function memoryEval(args: string[], env: Record<string, string>): Promise<{ status: number | null; stderr: string }> {
  const child = spawn(process.execPath, ["--import", "./test/stub-openrouter.mjs", "dist/memory-eval.js", ...args], { env: { ...process.env, OPENROUTER_API_KEY: "test-key", ...env }, stdio: ["ignore", "ignore", "pipe"] });
  let stderr = "";
  child.stderr.on("data", (chunk) => (stderr += chunk));
  return new Promise((resolve) => child.on("close", (status) => resolve({ status, stderr })));
}

const runDir = async (profile: string) => {
  const runs = join(profile, "evals", "memory", "runs");
  return join(runs, (await readdir(runs))[0]!);
};
const readEvents = async (dir: string) => (await readFile(join(dir, "events.jsonl"), "utf8")).trim().split("\n").map((line) => JSON.parse(line));

// The stub calls memory or library with the query after "memory: " or "library: ", and answers anything else without a tool.
test("the memory eval scores which probes read memory and whether the query returns the cited message, however it names it", async () => {
  const imladris = await imladrisWithStream();
  const { profile, golden } = await profileWith([
    { id: "a-by-source", kind: "explicit", probe: "memory: SELECT source, source_id, text FROM latest WHERE text LIKE '%dentista%'" },
    { id: "b-by-id", kind: "explicit", probe: "memory: SELECT id FROM latest WHERE text LIKE '%Paula%'" },
    { id: "c-by-passage", kind: "explicit", probe: "memory: SELECT snippet(items_fts, 1, '', '', '…', 32) FROM items_fts WHERE items_fts MATCH 'Paula'" },
    { id: "d-library", kind: "implicit", probe: "library: SELECT source, source_id FROM latest WHERE text LIKE '%entist%' ORDER BY id DESC" },
    { id: "e-answers", kind: "implicit", probe: "marca uma limpeza pra mim" },
  ]);
  const result = await memoryEval(["--profile", profile, "run", "test", golden, "--repeats", "2"], { FINROD_IMLADRIS_URL: imladris.url, FINROD_IMLADRIS_TOKEN: IMLADRIS_TOKEN, FINROD_IMLADRIS_LIBRARY_TOKEN: IMLADRIS_LIBRARY_TOKEN });
  assert.equal(result.status, 0, result.stderr);
  const dir = await runDir(profile);
  const metrics = JSON.parse(await readFile(join(dir, "metrics.json"), "utf8"));
  assert.equal(metrics.errors, 0);
  // Without --context, each probe arrives alone, so no cited message is in view.
  assert.equal(metrics["gold in context"], 0);
  assert.equal(metrics.all["memory call"].mean, 0.8);
  assert.equal(metrics.all["library call"].mean, 0.2);
  // A row named by source and source_id, by Imladris's id, or by a passage of the cited message all count.
  assert.equal(metrics.explicit["gold reached the model"].mean, 1);
  assert.equal(metrics.explicit["hit@5 | searched"].mean, 1);
  assert.equal(metrics.explicit["unnamed rows | searched"].mean, 0);
  // The library query returns the stranger's post first and the cited message second.
  assert.equal(metrics.implicit["MRR@10 | searched"].mean, 0.5);
  assert.equal(metrics.implicit["hit@5 | searched"].n, 1);
  const events = await readEvents(dir);
  assert.equal(events.length, 10);
  assert.deepEqual(events.find((event) => event.probe === "d-library").steps[0].calls[0].refs, ["x:900", "#2"]);
  const config = JSON.parse(await readFile(join(dir, "config.json"), "utf8"));
  assert.deepEqual(config.tools, ["web_search", "web_fetch", "memory", "library", "clock"]);
  assert.match(await readFile(join(dir, "instructions.md"), "utf8"), /call memory first/);
  // The library token reads the stranger's post; Finrod's own token never does.
  assert.ok(imladris.queries.some((query) => query.scope === "all"));
});

test("a run stops before any model request when Imladris lacks a cited message", async () => {
  const imladris = await stubImladris();
  const { profile, golden } = await profileWith([{ id: "a", kind: "explicit", probe: "qual era minha dentista?" }]);
  const result = await memoryEval(["--profile", profile, "run", "test", golden], { FINROD_IMLADRIS_URL: imladris.url, FINROD_IMLADRIS_TOKEN: IMLADRIS_TOKEN });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /Imladris lacks 1 of the 1 cited messages, such as #2/);
  assert.deepEqual((await readdir(profile)).sort(), ["evals", "golden.jsonl"]);
  assert.deepEqual(await readdir(join(profile, "evals", "memory")), ["snapshots"]);
});

test("with history before each probe, the eval flags probes whose cited message the model already sees", async () => {
  const imladris = await imladrisWithStream();
  const { profile, golden } = await profileWith([{ id: "a", kind: "explicit", probe: "qual era minha dentista?" }]);
  const result = await memoryEval(["--profile", profile, "run", "test", golden, "--repeats", "1", "--context", "6"], { FINROD_IMLADRIS_URL: imladris.url, FINROD_IMLADRIS_TOKEN: IMLADRIS_TOKEN });
  assert.equal(result.status, 0, result.stderr);
  const dir = await runDir(profile);
  // The history is #1 to #6, the whole stream; it holds #2, the cited message.
  assert.equal(JSON.parse(await readFile(join(dir, "metrics.json"), "utf8"))["gold in context"], 1);
  assert.match(dir, /-context6$/);
});

test("with the session as history, the model sees the compaction note before it and the memory rule beside the probe", async () => {
  const imladris = await imladrisWithStream();
  // The stub answers "first?" with the first user message it was sent, and "note?" with Finrod's note beside it.
  const { profile, golden } = await profileWith([
    { id: "first", kind: "explicit", probe: "first?" },
    { id: "note", kind: "implicit", probe: "note?" },
  ]);
  const result = await memoryEval(["--profile", profile, "run", "test", golden, "--repeats", "1", "--context", "session", "--note", "--reminder"], { FINROD_IMLADRIS_URL: imladris.url, FINROD_IMLADRIS_TOKEN: IMLADRIS_TOKEN });
  assert.equal(result.status, 0, result.stderr);
  const dir = await runDir(profile);
  assert.match(dir, /-contextsession-note-reminder$/);
  const events = await readEvents(dir);
  const reply = (id: string) => events.find((event) => event.probe === id).reply as string;
  // The session is #5 and #6, so the note says the messages before #5 are not shown.
  assert.match(reply("first"), /^First: The conversation history before this point was compacted[\s\S]*#5/);
  assert.match(reply("note"), /call memory first/);
  assert.ok(events.every((event) => !event.goldInContext));
});

test("a run stops after the smoke test when its projected cost exceeds what the key or the account has left", async () => {
  const imladris = await imladrisWithStream();
  const { profile, golden } = await profileWith([{ id: "a", kind: "explicit", probe: "qual era minha dentista?" }]);
  const env = { FINROD_IMLADRIS_URL: imladris.url, FINROD_IMLADRIS_TOKEN: IMLADRIS_TOKEN };
  const key = await memoryEval(["--profile", profile, "run", "test", golden, "--repeats", "3"], { ...env, FINROD_STUB_KEY_REMAINING: "0.0000001" });
  assert.notEqual(key.status, 0);
  assert.match(key.stderr, /projected \$[\d.]+ exceeds/);
  const dir = await runDir(profile);
  const files = await readdir(dir);
  assert.ok(files.includes("smoke.jsonl") && !files.includes("events.jsonl"));
  // Each run costs what OpenRouter charged for its requests, as each answer says.
  const smoke = (await readFile(join(dir, "smoke.jsonl"), "utf8")).trim().split("\n").map((line) => JSON.parse(line));
  assert.ok(smoke.every((event) => event.steps.every((step: { cost: number }) => step.cost === 0.001)));

  const account = await memoryEval(["--profile", profile, "run", "test", golden, "--repeats", "3"], { ...env, OPENROUTER_MANAGEMENT_KEY: "test-management-key", FINROD_STUB_KEY_REMAINING: "50", FINROD_STUB_ACCOUNT_BALANCE: "0.001" });
  assert.notEqual(account.status, 0);
  assert.match(account.stderr, /\$50\.00 left on the key, \$0\.00 in the account/);
  assert.match(account.stderr, /exceeds the \$0\.00 the eval may still spend/);
});
