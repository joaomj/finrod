// Measures the wiki's instructions, server/prompts/wiki-schema.md, against the facts the user labelled after a recap:
// how many facts the user removed they would still keep, and how many the user kept they would drop. It changes nothing
// and prints fact numbers only, never their text. On the server, from a build:
//   CLAUDE_DIRECTSDK_COMMAND=$HOME/.local/bin/claude node dist/wiki-eval.js <profile>/evals/recaps/*.json
// Each file is one recap: { recap, facts: [{ id, page, fact, label, cited: [{ source, text }] }] }, with label "kept"
// or "removed". FINROD_WIKI_MODEL picks the model, as for wiki updates; opus by default.
import { readFile } from "node:fs/promises";
import { createModels } from "@earendil-works/pi-ai/models";
import { createDirectSdkProvider } from "pi-claude-directsdk/src/provider.js";
import { closeAllSessions } from "pi-claude-directsdk/src/sdk/stream.js";
import evalPrompt from "./prompts/wiki-eval.md";
import schemaPrompt from "./prompts/wiki-schema.md";

type Fact = { id: string; page: string; fact: string; label: "kept" | "removed"; cited: { source: string; text: string | null }[] };
type Verdict = "keep" | "drop";

const PROVIDER = "claude-directsdk";
/** Pages judged at once; each is one Claude Code session. */
const PARALLEL = 4;

const files = process.argv.slice(2);
if (!files.length) throw new Error("Name the recap files to judge, such as <profile>/evals/recaps/*.json.");
const models = createModels();
models.setProvider(createDirectSdkProvider((message) => console.error(message)));
await models.refresh({ providers: [PROVIDER] });
const modelId = process.env.FINROD_WIKI_MODEL ?? "claude-opus-5-5";
const model = models.getModel(PROVIDER, modelId);
if (!model) throw new Error(`FINROD_WIKI_MODEL "${modelId}" is not in the ${PROVIDER} catalog.`);

/** The model's verdict on each fact of one page, by fact number, in a session of its own that sees no other page. */
async function judge(facts: Fact[], session: string): Promise<Map<string, Verdict>> {
  const listed = facts.map((fact) => [`${fact.id}. ${fact.fact}`, ...fact.cited.map(({ source, text }) => `  [${source}] ${text ?? "(not a message the user wrote)"}`)].join("\n"));
  const content = [evalPrompt.trim(), `Page ${facts[0]!.page}:`, ...listed].join("\n\n");
  const answer = await models.completeSimple(model!, { systemPrompt: schemaPrompt.trim(), messages: [{ role: "user", content, timestamp: Date.now() }] }, { sessionId: session });
  if (answer.stopReason === "error" || answer.stopReason === "aborted") throw new Error(`Judging ${facts[0]!.page} failed: ${answer.errorMessage ?? answer.stopReason}`);
  const text = answer.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("");
  return new Map([...text.matchAll(/^\W*([A-Z]+\d+)\W+(keep|drop)\b/gim)].map(([, id, verdict]) => [id!, verdict!.toLowerCase() as Verdict]));
}

try {
  for (const file of files) {
    const { recap, facts } = JSON.parse(await readFile(file, "utf8")) as { recap: number; facts: Fact[] };
    const byPage = new Map<string, Fact[]>();
    for (const fact of facts) byPage.set(fact.page, [...(byPage.get(fact.page) ?? []), fact]);
    const pages = [...byPage.values()];
    const verdicts = new Map<string, Verdict>();
    for (let next = 0; next < pages.length; next += PARALLEL) {
      for (const judged of await Promise.all(pages.slice(next, next + PARALLEL).map((page, n) => judge(page, `wiki-eval-${recap}-${next + n}`)))) for (const [id, verdict] of judged) verdicts.set(id, verdict);
    }
    const removed = facts.filter((fact) => fact.label === "removed");
    const kept = facts.filter((fact) => fact.label === "kept");
    const admitted = removed.filter((fact) => verdicts.get(fact.id) === "keep").map((fact) => fact.id);
    const lost = kept.filter((fact) => verdicts.get(fact.id) === "drop").map((fact) => fact.id);
    const unjudged = facts.filter((fact) => !verdicts.has(fact.id)).map((fact) => fact.id);
    const share = (part: unknown[], whole: unknown[]) => `${part.length} of ${whole.length} (${Math.round((part.length * 100) / whole.length)}%)`;
    console.log(
      [
        `Recap #${recap}, judged by ${modelId}:`,
        `  removed by the user, still kept: ${share(admitted, removed)}`,
        `  kept by the user, dropped:       ${share(lost, kept)}`,
        `  no verdict:                      ${unjudged.length}`,
        `  still kept: ${admitted.join(" ") || "none"}`,
        `  dropped:    ${lost.join(" ") || "none"}`,
        ...(unjudged.length ? [`  no verdict: ${unjudged.join(" ")}`] : []),
      ].join("\n"),
    );
  }
} finally {
  closeAllSessions();
}
