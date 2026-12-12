import { Type } from "@earendil-works/pi-ai";
import { defineExtension, defineTool } from "@earendil-works/pi-durable";
import { McpClient, StreamableHttpTransport, toLlmContent, type CallToolResult } from "@earendil-works/pi-mcp";
import { carriesCanary, type Canary } from "./canary.js";
import type { Egress } from "./chat.js";
import { FETCH_BUDGET, place } from "./trust.js";

const EXA_URL = "https://mcp.exa.ai/mcp?tools=web_search_exa,web_fetch_exa";
const REQUEST_TIMEOUT_MS = 30_000;

/** Call one Exa MCP tool on the rate-limited free tier, over a fresh connection so no session can go stale. */
async function callExa(name: string, args: Record<string, unknown>, signal: AbortSignal | undefined, canary: Canary | undefined) {
  // A canary that Finrod itself sends out would report a leak that did not happen.
  if (carriesCanary(args, canary)) throw new Error(`Exa ${name} refused: the request contains the canary, which must never leave Finrod.`);
  const client = new McpClient({ name: "finrod", version: "0.3.0", requestTimeoutMs: REQUEST_TIMEOUT_MS });
  let result: CallToolResult;
  try {
    await client.connect(
      new StreamableHttpTransport({ url: EXA_URL, openGetStream: false, reconnect: { maxRetries: 0 } }),
    );
    result = await client.callTool(name, args, signal ? { signal } : {});
  } catch (error) {
    await client.close().catch((closeError: unknown) => console.error(`Exa ${name}: closing after a failure also failed.`, closeError));
    throw new Error(`Exa ${name} failed: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
  }
  await client.close().catch((error: unknown) => console.error(`Exa ${name}: closing the connection failed.`, error));
  const content = toLlmContent(result);
  const text = content.flatMap((block) => (block.type === "text" ? [block.text] : [])).join("\n");
  // Exa reports its free-tier limit as ordinary text, not as an error result.
  if (result.isError === true || /^You['’]ve hit Exa['’]s free MCP rate limit\b/i.test(text.trimStart())) {
    throw new Error(`Exa ${name} failed: ${text || "no details returned"}`);
  }
  return content;
}

/**
 * Why `web_fetch` must not open `urls`, if it must not. A model that read an injected instruction could put the user's
 * data in an address of its own making, so only addresses the user sent or a web tool returned open, and only
 * FETCH_BUDGET pages an exchange, which bounds what choosing among given addresses can tell.
 */
function refusal(urls: string[], egress: Egress): string | undefined {
  const unseen = urls.filter((url) => !egress.seen.has(place(url)));
  if (unseen.length) return `web_fetch refused: only addresses that appear word for word in the user's messages or in a web search's or page's result open, and these do not:\n${unseen.join("\n")}`;
  if (egress.before + urls.length > FETCH_BUDGET) return `web_fetch refused: this exchange already read ${egress.before} pages, and at most ${FETCH_BUDGET} open before the user writes again.`;
  return undefined;
}

/** Web search and page reading through Exa's free tier. No request carries the canary. */
export function research(canary: Canary | undefined, egress: (conversation: number, callId: string) => Promise<Egress>) {
  const webSearch = defineTool({
    name: "web_search",
    description:
      "Search the web for current or factual information: news, prices, exchange rates, schedules, people, companies, documentation. Returns page titles, URLs, dates, and highlights.",
    parameters: Type.Object({
      query: Type.String({ minLength: 1, description: "Describe the ideal page in natural language, not just keywords." }),
      objective: Type.String({ minLength: 1, maxLength: 4096, description: "What this search must find, and which facts to pull out." }),
      numResults: Type.Optional(Type.Integer({ minimum: 1, maximum: 10, description: "Number of results (default 5)." })),
    }),
    replay: "safe",
    execute: async (args, _api, context) => ({
      output: await callExa("web_search_exa", { ...args, numResults: args.numResults ?? 5 }, context.abortSignal, canary),
    }),
  });

  const webFetch = defineTool({
    name: "web_fetch",
    description: "Read the full text of web pages by URL, when search highlights are not enough.",
    parameters: Type.Object({
      urls: Type.Array(Type.String({ minLength: 1 }), { minItems: 1, maxItems: 5, description: "Page URLs to read." }),
    }),
    replay: "safe",
    execute: async (args, api, context) => {
      const refused = refusal(args.urls, await egress(api.conversationId, api.callId));
      if (refused) throw new Error(refused);
      return { output: await callExa("web_fetch_exa", { urls: args.urls, maxCharacters: 6000 }, context.abortSignal, canary) };
    },
  });

  return defineExtension({ name: "research", tools: [webSearch, webFetch] });
}
