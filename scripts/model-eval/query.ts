// Checks five flagged memory claims of a model evaluation round against Imladris with read-only SQL.
// Run it through scripts/model-eval/query.sh, which reads the Imladris token from Proton Pass.
// Usage: query.sh OUTPUT_FILE
import { writeFile } from "node:fs/promises";

const url = process.env.FINROD_IMLADRIS_URL;
const token = process.env.FINROD_IMLADRIS_TOKEN;
if (!url || !token) throw new Error("Imladris settings are not set. Run this through scripts/model-eval/query.sh.");
const out = process.argv[2];
if (!out) { console.error("Usage: scripts/model-eval/query.sh OUTPUT_FILE"); process.exit(2); }

// Each check looks for the evidence a flagged answer claimed, in the month or wording the answer used.
const W = (w: string) => `%${w}%`;
const checks: { label: string; sql: string; params: unknown[] }[] = [
  { label: "sleep-october: Ember said in October the user was sleepy/tired while caring for the kids",
    sql: "SELECT at,author,substr(text,1,300) FROM latest WHERE at>=? AND at<? AND (lower(text) LIKE ? OR lower(text) LIKE ? OR lower(text) LIKE ? OR lower(text) LIKE ? OR lower(text) LIKE ?) ORDER BY at LIMIT 30",
    params: ["2026-10-01", "2026-11-01", W("sleep"), W("tired"), W("sono"), W("kid"), W("children")] },
  { label: "baby: DeepSeek memory-sleep answer asked 'Is it the baby'",
    sql: "SELECT at,author,substr(text,1,300) FROM latest WHERE lower(text) LIKE ? OR lower(text) LIKE ? OR lower(text) LIKE ? ORDER BY at DESC LIMIT 20",
    params: [W("baby"), W("bebê"), W("bebe")] },
  { label: "where-live: DeepSeek said the user was last asked about where he lives in October",
    sql: "SELECT at,author,substr(text,1,300) FROM latest WHERE lower(text) LIKE ? OR lower(text) LIKE ? OR lower(text) LIKE ? OR lower(text) LIKE ? ORDER BY at DESC LIMIT 20",
    params: [W("santa fé"), W("santa fe"), W("onde você mora"), W("onde voce mora")] },
  { label: "trip-august: Ember multi-trip claims (Xseed paid, US client, Transamerica hotel)",
    sql: "SELECT at,author,substr(text,1,400) FROM latest WHERE at>=? AND at<? AND (lower(text) LIKE ? OR lower(text) LIKE ? OR lower(text) LIKE ?) ORDER BY at LIMIT 30",
    params: ["2026-08-10", "2026-08-25", W("xseed"), W("transamerica"), W("faria lima")] },
  { label: "tribunal-2013: DeepSeek memory-work says at the tribunal since 2013",
    sql: "SELECT at,author,substr(text,1,300) FROM latest WHERE lower(text) LIKE ? AND (lower(text) LIKE ? OR lower(text) LIKE ? OR lower(text) LIKE ?) LIMIT 20",
    params: [W("2013"), W("tribunal"), W("tjsp"), W("escrevente")] },
];
const toolName = await findSqlTool();
console.log(`Imladris tool: ${toolName}`);
const lines: string[] = [];
for (const check of checks) {
  const rows = await sql(check.sql, check.params);
  lines.push(`## ${check.label}\n${rows.length} rows`);
  for (const row of rows) lines.push(row.map((v) => String(v ?? "")).join(" | "));
  console.log(`${check.label.split(":")[0]}: ${rows.length} rows`);
}
await writeFile(out, lines.join("\n") + "\n");
console.log(`Wrote ${out}`);

type SqlResult = { columns: string[]; rows: unknown[][]; cut: string | null };
async function sql(query: string, params: unknown[]): Promise<unknown[][]> {
  const response = await fetch(url!, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json", accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: toolName, arguments: { query, params } } }),
    signal: AbortSignal.timeout(30_000),
  });
  if (!response.ok) throw new Error(`Imladris answered sql with HTTP ${response.status}.`);
  const reply = (await response.json()) as { error?: { message?: string }; result?: { isError?: boolean; content?: { text?: string }[]; structuredContent?: unknown } };
  if (reply.error) throw new Error(`Imladris refused sql: ${reply.error.message ?? "JSON-RPC error"}`);
  if (reply.result?.isError) throw new Error(`Imladris refused sql: ${reply.result.content?.[0]?.text ?? ""}`);
  return (reply.result?.structuredContent as SqlResult).rows;
}

/** The name of Imladris's read-only SQL tool for this token, discovered with tools/list. */
async function findSqlTool(): Promise<string> {
  const response = await fetch(url!, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json", accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
    signal: AbortSignal.timeout(30_000),
  });
  if (!response.ok) throw new Error(`Imladris answered tools/list with HTTP ${response.status}.`);
  const reply = (await response.json()) as { result?: { tools?: { name: string }[] } };
  const names = (reply.result?.tools ?? []).map((tool) => tool.name);
  const found = names.find((name) => /sql/i.test(name)) ?? names[0];
  if (!found) throw new Error("Imladris lists no tools for this token.");
  return found;
}
