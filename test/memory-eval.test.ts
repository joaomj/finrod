import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

/** A profile with a snapshot: the user once named their dentist, and a later message closes the stream. */
async function profileWithSnapshot() {
  const profile = await mkdtemp(join(tmpdir(), "finrod-memory-eval-"));
  const snapshot = join(profile, "evals", "memory", "snapshots", "test");
  await mkdir(join(snapshot, "wiki"), { recursive: true });
  const messages = [
    { id: 1, role: "user", at: 1, text: "bom dia" },
    { id: 2, role: "user", at: 2, text: "minha dentista é a Dra. Paula" },
    { id: 3, role: "assistant", at: 3, text: "Anotado." },
    { id: 4, role: "user", at: 4, text: "até amanhã" },
    // A new session: more than 3 hours after the message before.
    { id: 5, role: "user", at: 5 * 3600_000, text: "voltei" },
    { id: 6, role: "assistant", at: 5 * 3600_000 + 1, text: "Oi de novo." },
  ];
  await writeFile(join(snapshot, "stream.jsonl"), messages.map((message) => JSON.stringify(message)).join("\n"));
  await writeFile(join(snapshot, "wiki", "core.md"), "- The user's dentist is Dra. Paula (source: #2)\n");
  await writeFile(join(snapshot, "wiki", "index.md"), "");
  // The stub searches when a message starts with "search:", and answers anything else without a tool.
  const probes = [
    { id: "searches", kind: "explicit", probe: "search: dentista", gold: ["#2"], fact: "dentist", page: "core.md", sources: [{ ref: "#2", text: messages[1]!.text }] },
    { id: "answers", kind: "implicit", probe: "marca uma limpeza pra mim", gold: ["#2"], fact: "dentist", page: "core.md", sources: [{ ref: "#2", text: messages[1]!.text }] },
  ];
  const golden = join(profile, "golden.jsonl");
  await writeFile(golden, probes.map((probe) => JSON.stringify(probe)).join("\n"));
  return { profile, golden };
}

test("the memory eval scores which probes call memory and whether search returns the cited message", async () => {
  const { profile, golden } = await profileWithSnapshot();
  const result = spawnSync(process.execPath, ["--import", "./test/stub-openrouter.mjs", "dist/memory-eval.js", "--profile", profile, "run", "test", golden, "--repeats", "2"], {
    env: { ...process.env, OPENROUTER_API_KEY: "test-key" },
    encoding: "utf8",
  });
  assert.equal(result.status, 0, result.stderr);
  const [run] = await readdir(join(profile, "evals", "memory", "runs"));
  const dir = join(profile, "evals", "memory", "runs", run!);
  const metrics = JSON.parse(await readFile(join(dir, "metrics.json"), "utf8"));
  assert.deepEqual(metrics.errors, { push: 0, pull: 0 });
  // Without --context, each probe arrives alone, so no cited message is in view.
  assert.equal(metrics["gold in context"], 0);
  for (const arm of ["push", "pull"]) {
    assert.equal(metrics.arms[arm].all["memory call"].mean, 0.5, arm);
    assert.equal(metrics.arms[arm].explicit["hit@5 | searched"].mean, 1, arm);
    assert.equal(metrics.arms[arm].implicit["hit@5 | searched"].n, 0, arm);
  }
  // "search: dentista" as the query finds #2; the other probe shares no word with it.
  assert.equal(metrics["probe as query"].explicit["hit@5"].mean, 1);
  assert.equal(metrics["probe as query"].implicit["hit@5"].mean, 0);
  const events = (await readFile(join(dir, "events.jsonl"), "utf8")).trim().split("\n");
  assert.equal(events.length, 8);
  // Concurrent searches on one index return each message once.
  for (const event of events.map((line) => JSON.parse(line))) {
    for (const call of event.steps.flatMap((step: { calls: { refs?: string[] }[] }) => step.calls)) if (call.refs) assert.equal(new Set(call.refs).size, call.refs.length);
  }
  const config = JSON.parse(await readFile(join(dir, "config.json"), "utf8"));
  assert.deepEqual(config.arms.map((arm: { tools: string[] }) => arm.tools.includes("read_page")), [true, false]);
  assert.match(await readFile(join(dir, "instructions-push.md"), "utf8"), /Dra\. Paula/);
  assert.doesNotMatch(await readFile(join(dir, "instructions-pull.md"), "utf8"), /Dra\. Paula|wiki/);
});

test("with history before each probe, the eval flags probes whose cited message the model already sees", async () => {
  const { profile, golden } = await profileWithSnapshot();
  const result = spawnSync(process.execPath, ["--import", "./test/stub-openrouter.mjs", "dist/memory-eval.js", "--profile", profile, "run", "test", golden, "--repeats", "1", "--arms", "pull", "--context", "6"], {
    env: { ...process.env, OPENROUTER_API_KEY: "test-key" },
    encoding: "utf8",
  });
  assert.equal(result.status, 0, result.stderr);
  const [run] = await readdir(join(profile, "evals", "memory", "runs"));
  const metrics = JSON.parse(await readFile(join(profile, "evals", "memory", "runs", run!, "metrics.json"), "utf8"));
  // The history is #1 to #6, the whole stream; it holds #2, the cited message.
  assert.equal(metrics["gold in context"], 2);
  assert.match(run!, /-context6$/);
});

test("a run whose projected cost exceeds what the key has left stops after the smoke test", async () => {
  const { profile, golden } = await profileWithSnapshot();
  const result = spawnSync(process.execPath, ["--import", "./test/stub-openrouter.mjs", "dist/memory-eval.js", "--profile", profile, "run", "test", golden, "--repeats", "3"], {
    env: { ...process.env, OPENROUTER_API_KEY: "test-key", FINROD_STUB_KEY_REMAINING: "0.0000001" },
    encoding: "utf8",
  });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /projected \$[\d.]+ exceeds/);
  // Each run costs what OpenRouter charged for its requests, as the generation records say.
  const smoke = (await readFile(join(profile, "evals", "memory", "runs", (await readdir(join(profile, "evals", "memory", "runs")))[0]!, "smoke.jsonl"), "utf8")).trim().split("\n").map((line) => JSON.parse(line));
  assert.ok(smoke.every((event) => event.steps.every((step: { cost: number }) => step.cost === 0.001)));
  const [run] = await readdir(join(profile, "evals", "memory", "runs"));
  const files = await readdir(join(profile, "evals", "memory", "runs", run!));
  assert.ok(files.includes("smoke.jsonl"));
  assert.ok(!files.includes("events.jsonl"));
});

test("with the session as history, the model sees the compaction note before it and the memory rule beside the probe", async () => {
  const { profile } = await profileWithSnapshot();
  const golden = join(profile, "probes.jsonl");
  // The stub answers "first?" with the first user message it was sent, and "notes?" with Finrod's notes beside it.
  const probes = [
    { id: "first", kind: "explicit", probe: "first?", gold: ["#2"], fact: "dentist", page: "core.md", sources: [] },
    { id: "beside", kind: "implicit", probe: "notes?", gold: ["#2"], fact: "dentist", page: "core.md", sources: [] },
  ];
  await writeFile(golden, probes.map((probe) => JSON.stringify(probe)).join("\n"));
  const result = spawnSync(process.execPath, ["--import", "./test/stub-openrouter.mjs", "dist/memory-eval.js", "--profile", profile, "run", "test", golden, "--repeats", "1", "--arms", "pull", "--context", "session", "--note", "--reminder"], {
    env: { ...process.env, OPENROUTER_API_KEY: "test-key" },
    encoding: "utf8",
  });
  assert.equal(result.status, 0, result.stderr);
  const [run] = await readdir(join(profile, "evals", "memory", "runs"));
  assert.match(run!, /-contextsession-note-reminder$/);
  const events = (await readFile(join(profile, "evals", "memory", "runs", run!, "events.jsonl"), "utf8")).trim().split("\n").map((line) => JSON.parse(line));
  const reply = (id: string) => events.find((event) => event.probe === id).reply as string;
  // The session is #5 and #6, so the note says the messages before #5 are not shown.
  assert.match(reply("first"), /^First: The conversation history before this point was compacted[\s\S]*before #5 are no longer shown/);
  assert.match(reply("beside"), /call search first/);
  assert.ok(events.every((event) => !event.goldInContext));
});

test("a run stops after the smoke test when the account's balance cannot cover it, though the key's limit can", async () => {
  const { profile, golden } = await profileWithSnapshot();
  const result = spawnSync(process.execPath, ["--import", "./test/stub-openrouter.mjs", "dist/memory-eval.js", "--profile", profile, "run", "test", golden, "--repeats", "3"], {
    env: { ...process.env, OPENROUTER_API_KEY: "test-key", OPENROUTER_MANAGEMENT_KEY: "test-management-key", FINROD_STUB_KEY_REMAINING: "50", FINROD_STUB_ACCOUNT_BALANCE: "0.001" },
    encoding: "utf8",
  });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /\$50\.00 left on the key, \$0\.00 in the account/);
  assert.match(result.stderr, /exceeds the \$0\.00 the eval may still spend/);
});
