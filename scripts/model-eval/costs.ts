// Fetches OpenRouter's record of each request in the given run folders: what it cost and which provider served it.
// Run it through scripts/model-eval/costs.sh, which reads the OpenRouter key from Proton Pass.
import { existsSync } from "node:fs";
import { appendFile, readFile } from "node:fs/promises";
import { join, resolve } from "node:path";

type Generation = { total_cost?: number; provider_name?: string; model?: string; upstream_inference_cost?: number };

const key = process.env.OPENROUTER_API_KEY;
if (!key) throw new Error("OPENROUTER_API_KEY is not set. Run this through scripts/model-eval/costs.sh.");
const dirs = process.argv.slice(2).map((dir) => resolve(dir));
if (!dirs.length) {
  console.error("Usage: scripts/model-eval/costs.sh RUN_DIR [RUN_DIR ...]");
  process.exit(2);
}

for (const dir of dirs) {
  const path = join(dir, "costs.jsonl");
  const done = new Set(
    existsSync(path) ? (await readFile(path, "utf8")).split("\n").filter(Boolean).map((line) => (JSON.parse(line) as { responseId: string }).responseId) : [],
  );
  const ids = new Set<string>();
  for (const line of (await readFile(join(dir, "results.jsonl"), "utf8")).split("\n").filter(Boolean)) {
    for (const request of (JSON.parse(line) as { requests: { responseId?: string }[] }).requests)
      if (request.responseId && !done.has(request.responseId)) ids.add(request.responseId);
  }
  console.log(`${dir}: ${ids.size} requests to fetch, ${done.size} already fetched`);
  let failed = 0;
  let total = 0;
  for (const id of ids) {
    const generation = await fetchGeneration(id);
    if (!generation) {
      failed++;
      continue;
    }
    const entry = { responseId: id, cost: generation.total_cost ?? 0, provider: generation.provider_name ?? "unknown", model: generation.model ?? "" };
    total += entry.cost;
    await appendFile(path, JSON.stringify(entry) + "\n");
  }
  console.log(`${dir}: fetched ${ids.size - failed}, $${total.toFixed(4)}; ${failed} failed. Run again to retry failures.`);
}

async function fetchGeneration(id: string): Promise<Generation | undefined> {
  for (let attempt = 1; attempt <= 4; attempt++) {
    const response = await fetch(`https://openrouter.ai/api/v1/generation?id=${encodeURIComponent(id)}`, {
      headers: { authorization: `Bearer ${key}` },
    });
    if (response.ok) return ((await response.json()) as { data: Generation }).data;
    if (response.status === 401 || response.status === 403) throw new Error(`OpenRouter refused the key (HTTP ${response.status}).`);
    if (attempt < 4 && (response.status === 429 || response.status >= 500 || response.status === 404))
      await new Promise((done) => setTimeout(done, 1000 * 2 ** attempt));
    else {
      console.error(`${id}: HTTP ${response.status}`);
      return undefined;
    }
  }
  return undefined;
}
