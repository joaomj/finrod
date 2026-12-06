// The memory eval: does the chat model call its memory when a message needs it, and does search bring back what the user
// said? It runs outside Finrod, on a snapshot of the profile's data, and never writes to Finrod's database or chat.
// Everything it writes stays under <profile>/evals/memory, in the encrypted data folder. On the server, use
// deploy/memory-eval, which reads the OpenRouter key from Proton Pass. The commands:
//   snapshot                                    freeze the stream and the wiki; prints the snapshot ID
//   golden draft <snapshot> [--generator id] [--limit n]
//   golden judge [--judge id]                  decide the clear probes; leave the unsure and a sample for review
//   golden review                               accept, reject, or edit each drafted probe in the terminal
//   golden freeze <version>                     write golden-v<version>.jsonl from the accepted probes
//   misses <snapshot> <golden.jsonl> <run folder>...  where search ranks the cited message for the runs' queries; no model calls
//   run <snapshot> <golden.jsonl> [--arms push,pull] [--model id] [--repeats n] [--context n|all|session] [--context-tokens n] [--note] [--reminder] [--kind explicit|implicit] [--limit n] [--concurrency n]
import { homedir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { draft, freeze, judge, review } from "./golden.js";
import { misses } from "./misses.js";
import { run } from "./run.js";
import { snapshot } from "./snapshot.js";

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    profile: { type: "string", default: join(homedir(), ".local/share/finrod/data/profiles/default") },
    generator: { type: "string", default: "anthropic/claude-sonnet-5.5" },
    // Another family than the generator, so the judge does not grade its own kind of writing.
    judge: { type: "string", default: "openai/gpt-6.1-sol" },
    model: { type: "string", default: "deepseek/deepseek-v4.1-flash-1017" },
    arms: { type: "string", default: "push,pull" },
    repeats: { type: "string", default: "3" },
    concurrency: { type: "string", default: "8" },
    limit: { type: "string" },
    // Newest stream messages before each probe, as in the chat; 0 sends each probe alone, "all" the whole stream.
    context: { type: "string", default: "0" },
    // The compaction note before the history, and the memory rule beside each probe.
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
const [command, sub, argument] = positionals;
const usage = "Usage: memory-eval snapshot | golden draft <snapshot> | golden judge | golden review | golden freeze <version> | misses <snapshot> <golden.jsonl> <run folder>... | run <snapshot> <golden.jsonl>";

if (command === "snapshot") console.log(await snapshot(profile));
else if (command === "golden" && sub === "draft" && argument) await draft(profile, argument, values.generator, limit);
else if (command === "golden" && sub === "judge") await judge(profile, values.judge);
else if (command === "golden" && sub === "review") await review(profile);
else if (command === "golden" && sub === "freeze" && argument) await freeze(profile, count("version", argument)!);
else if (command === "misses" && sub && argument && positionals.length > 3) console.log(await misses(profile, sub, argument, positionals.slice(3)));
else if (command === "run" && sub && argument) {
  await run(profile, { snapshot: sub, golden: argument, arms: values.arms.split(","), model: values.model, repeats: count("repeats", values.repeats)!, ...(kind ? { kind } : {}), context: values["context-tokens"] !== undefined ? { tokens: count("context-tokens", values["context-tokens"])! } : values.context === "0" ? 0 : values.context === "all" ? Infinity : values.context === "session" ? "session" : count("context", values.context)!, note: values.note, reminder: values.reminder, concurrency: count("concurrency", values.concurrency)!, ...(limit ? { limit } : {}) });
} else {
  console.error(usage);
  process.exit(2);
}
