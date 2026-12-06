import type { Api, AssistantMessage, Model } from "@earendil-works/pi-ai";
import { createModels, type Models } from "@earendil-works/pi-ai/models";
import { privateOpenRouter } from "../../server/chat.js";

/** An OpenRouter model, routed like Finrod's chat: only to endpoints that keep no prompts and collect no data. */
export async function openRouter(ids: string[]): Promise<{ models: Models; byId: Map<string, Model<Api>> }> {
  if (!process.env.OPENROUTER_API_KEY) throw new Error("OPENROUTER_API_KEY is not set. Run the eval through deploy/memory-eval, which reads it from the Proton Pass item finrod-eval.");
  readCharges();
  const models = createModels();
  models.setProvider(privateOpenRouter());
  await models.refresh({ providers: ["openrouter"] });
  const byId = new Map<string, Model<Api>>();
  for (const id of ids) {
    const model = models.getModel("openrouter", id);
    if (!model) throw new Error(`"${id}" is not in the OpenRouter catalog. Pick a model id from https://openrouter.ai/models.`);
    byId.set(id, model);
  }
  return { models, byId };
}

export function textOf(message: AssistantMessage): string {
  return message.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("");
}

const API = "https://openrouter.ai/api/v1";
const get = async (path: string, key: string) => {
  const response = await fetch(`${API}${path}`, { headers: { authorization: `Bearer ${key}` } });
  return { status: response.status, body: await response.text() };
};

/** OpenRouter's charge for each answer and the provider that served it, by the answer's ID; see `charged`. */
const charges = new Map<string, Promise<{ cost: number | undefined; provider: string | undefined }>>();

/**
 * Read the charge OpenRouter puts in each streamed answer, `usage.cost`, beside pi-ai, which drops it and prices the
 * request from the catalog's list prices instead; those came to a third to a half of the charge. OpenRouter keeps no
 * generation record of a zero-retention request, so the stream is the only place the charge appears.
 */
function readCharges() {
  const inner = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    const response = await inner(input, init);
    const url = input instanceof Request ? input.url : String(input);
    if (!url.endsWith("/chat/completions") || !response.ok || !response.body) return response;
    const [mine, theirs] = response.body.tee();
    let found!: (id: string) => void;
    const id = new Promise<string>((resolve) => (found = resolve));
    const cost = (async () => {
      let charge: number | undefined;
      let provider: string | undefined;
      let buffer = "";
      const decoder = new TextDecoder();
      for await (const bytes of mine) {
        buffer += decoder.decode(bytes, { stream: true });
        const lines = buffer.split("\n");
        buffer = lines.pop()!;
        for (const line of lines) {
          if (!line.startsWith("data: {")) continue;
          const chunk = JSON.parse(line.slice(6)) as { id?: string; provider?: string; usage?: { cost?: number } };
          provider ??= chunk.provider;
          if (chunk.id) found(chunk.id);
          if (chunk.usage?.cost !== undefined) charge = chunk.usage.cost;
        }
      }
      return { cost: charge, provider };
    })();
    void id.then((value) => charges.set(value, cost));
    return new Response(theirs, response);
  };
}

/** What OpenRouter charged for the request that produced `message`, in dollars, and the provider it routed to. */
export async function charged(message: AssistantMessage): Promise<{ cost: number; provider: string | undefined }> {
  const { cost, provider } = (message.responseId === undefined ? undefined : await charges.get(message.responseId)) ?? {};
  if (cost === undefined) throw new Error(`OpenRouter's answer ${message.responseId ?? "without an ID"} carried no charge (usage.cost), so its cost is unknown.`);
  return { cost, provider };
}

/**
 * What the eval may still spend, in dollars: the smaller of what the key's limit leaves and the account's balance.
 * Only a management key reads the balance (OPENROUTER_MANAGEMENT_KEY); without one, the balance is unknown.
 */
export async function spendable(): Promise<{ key: number | undefined; account: number | undefined }> {
  const key = await get("/key", process.env.OPENROUTER_API_KEY!);
  if (key.status !== 200) throw new Error(`Reading the OpenRouter key's limit failed: ${key.status} ${key.body}`);
  const remaining = (JSON.parse(key.body) as { data: { limit_remaining: number | null } }).data.limit_remaining ?? undefined;
  const management = process.env.OPENROUTER_MANAGEMENT_KEY;
  if (!management) return { key: remaining, account: undefined };
  const credits = await get("/credits", management);
  if (credits.status !== 200) throw new Error(`Reading the OpenRouter account's balance failed: ${credits.status} ${credits.body}`);
  const { total_credits, total_usage } = (JSON.parse(credits.body) as { data: { total_credits: number; total_usage: number } }).data;
  return { key: remaining, account: total_credits - total_usage };
}

/** Fail on a request that errored, with the model's message, instead of reading an empty answer as one. */
export function checked(message: AssistantMessage, what: string): AssistantMessage {
  if (message.stopReason === "error" || message.stopReason === "aborted") throw new Error(`${what} failed: ${message.errorMessage ?? message.stopReason}`);
  return message;
}

/** Run `work` on every item, at most `limit` at once, in input order. */
export async function pool<T, R>(items: T[], limit: number, work: (item: T, index: number) => Promise<R>): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const index = next++;
      results[index] = await work(items[index]!, index);
    }
  }));
  return results;
}
