// Checks five flagged memory claims of a model evaluation round against Imladris.
// Run it through scripts/model-eval/query.sh, which reads the Imladris token from Proton Pass.
// Usage: query.sh OUTPUT_FILE
import { writeFile } from "node:fs/promises";

const url = process.env.FINROD_IMLADRIS_URL;
const token = process.env.FINROD_IMLADRIS_TOKEN;
if (!url || !token) throw new Error("Imladris settings are not set. Run this through scripts/model-eval/query.sh.");
const out = process.argv[2];
if (!out) { console.error("Usage: scripts/model-eval/query.sh OUTPUT_FILE"); process.exit(2); }

// Each check searches for the evidence a flagged answer claimed, in the month or wording the answer used.
const checks: { label: string; args: object }[] = [
  { label: "sleep-october: Ember said in October the user was sleepy/tired while caring for the kids",
    args: { query: "sleepy tired kids sleep", after: "2026-10-01", before: "2026-11-01", limit: 30 } },
  { label: "sleep-october-es: same claim, Portuguese wording",
    args: { query: "sono cansado crianças dormi", after: "2026-10-01", before: "2026-11-01", limit: 30 } },
  { label: "baby: DeepSeek memory-sleep answer asked 'Is it the baby'",
    args: { query: "baby bebê", limit: 20 } },
  { label: "where-live: DeepSeek said the user was last asked about where he lives in October",
    args: { query: "Santa Fé do Sul onde mora", limit: 20 } },
  { label: "trip-august: Ember multi-trip claims (Xseed paid, US client, Transamerica hotel)",
    args: { query: "Xseed Transamerica Faria Lima", after: "2026-08-01", before: "2026-09-01", limit: 30 } },
  { label: "tribunal-2013: DeepSeek memory-work says at the tribunal since 2013",
    args: { query: "tribunal 2013 TJSP escrevente", limit: 20 } },
];

const lines: string[] = [];
for (const check of checks) {
  const result = await callTool("search_items", check.args);
  lines.push(`## ${check.label}\nargs: ${JSON.stringify(check.args)}\n${JSON.stringify(result, null, 1)}`);
  console.log(`${check.label.split(":")[0]}: done`);
}
await writeFile(out, lines.join("\n\n") + "\n");
console.log(`Wrote ${out}`);

async function callTool(name: string, args: object): Promise<unknown> {
  const response = await fetch(url!, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json", accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
    signal: AbortSignal.timeout(30_000),
  });
  if (!response.ok) throw new Error(`Imladris answered ${name} with HTTP ${response.status}.`);
  const reply = (await response.json()) as { error?: { message?: string }; result?: { isError?: boolean; content?: { text?: string }[]; structuredContent?: unknown } };
  if (reply.error) throw new Error(`Imladris refused ${name}: ${reply.error.message ?? "JSON-RPC error"}`);
  if (reply.result?.isError) throw new Error(`Imladris refused ${name}: ${reply.result.content?.[0]?.text ?? ""}`);
  return reply.result?.structuredContent ?? reply.result?.content ?? null;
}
