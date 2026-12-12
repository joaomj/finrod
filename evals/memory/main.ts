// The memory eval: does the chat model call memory when a message needs it, and does its query bring back what the user
// said? It runs outside Finrod, with Finrod's instructions and tools, on a snapshot of the stream, and reads the live
// Imladris with Finrod's tokens. It never writes to Finrod's database, its chat, or Imladris. Everything it writes stays
// under <profile>/evals/memory, in the encrypted data folder. On the server, use deploy/memory-eval, which reads the
// OpenRouter key from Proton Pass and the Imladris address and tokens from finrod-data.service. The commands:
//   snapshot                       freeze the stream; prints the snapshot ID
//   run <snapshot> <golden.jsonl> [--model id] [--repeats n] [--context n|all|session] [--context-tokens n] [--note] [--reminder] [--kind explicit|implicit] [--limit n] [--concurrency n]
import { homedir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { Imladris } from "../../server/imladris.js";
import { run } from "./run.js";
import { snapshot } from "./snapshot.js";

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    profile: { type: "string", default: join(homedir(), ".local/share/finrod/data/profiles/default") },
    model: { type: "string", default: "deepseek/deepseek-v4.1-flash-1017" },
    repeats: { type: "string", default: "3" },
    concurrency: { type: "string", default: "8" },
    limit: { type: "string" },
    // Newest stream messages before each probe, as in the chat; 0 sends each probe alone, "all" the whole stream.
    context: { type: "string", default: "0" },
    // The compaction note before the history, and the memory rule in the note beside each probe.
    note: { type: "boolean", default: false },
    reminder: { type: "boolean", default: false },
    // The newest messages up to this many tokens before each probe, instead of --context.
    "context-tokens": { type: "string" },
    kind: { type: "string" },
  },
});
const profile = values.profile;
const count = (name: string, value: string | undefined) => {
  if (value === undefined) return undefined;
  const n = Number(value);
  if (!Number.isInteger(n) || n < 1) throw new Error(`--${name} must be a whole number of at least 1; got "${value}".`);
  return n;
};
const limit = count("limit", values.limit);
const kind = values.kind;
if (kind !== undefined && kind !== "explicit" && kind !== "implicit") throw new Error(`--kind must be explicit or implicit; got "${kind}".`);
const [command, snapshotId, golden] = positionals;
const usage = "Usage: memory-eval snapshot | run <snapshot> <golden.jsonl>";

/** Finrod's Imladris address and tokens, as finrod-data.service writes them for Finrod. */
function imladris() {
  const { FINROD_IMLADRIS_URL: url, FINROD_IMLADRIS_TOKEN: token, FINROD_IMLADRIS_LIBRARY_TOKEN: libraryToken } = process.env;
  if (!url || !token) throw new Error("FINROD_IMLADRIS_URL and FINROD_IMLADRIS_TOKEN are not set. Run the eval through deploy/memory-eval, which reads them as Finrod does.");
  return { memory: new Imladris(url, token), library: libraryToken ? new Imladris(url, libraryToken) : undefined };
}

if (command === "snapshot") console.log(await snapshot(profile));
else if (command === "run" && snapshotId && golden) {
  const context = values["context-tokens"] !== undefined ? { tokens: count("context-tokens", values["context-tokens"])! } : values.context === "0" ? 0 : values.context === "all" ? Infinity : values.context === "session" ? ("session" as const) : count("context", values.context)!;
  await run(profile, { snapshot: snapshotId, golden, model: values.model, repeats: count("repeats", values.repeats)!, ...(kind ? { kind } : {}), context, note: values.note, reminder: values.reminder, concurrency: count("concurrency", values.concurrency)!, ...(limit ? { limit } : {}), ...imladris() });
} else {
  console.error(usage);
  process.exit(2);
}
