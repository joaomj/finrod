import type { ChatMessage, Threads } from "./chat.js";
import type { ChatGPT, ImportedMessage } from "./chatgpt.js";

export type SqlResult = { columns: string[]; rows: unknown[][]; cut: string | null };

/** Messages per `append` call; the first sync sends the whole log. */
const BATCH = 200;
/** How often a sync runs without a new message, so one that failed is sent again. */
const RETRY_MS = 60_000;

/** Imladris, the owner's store of everything said and read, reached with plain JSON-RPC over its MCP endpoint. */
export class Imladris {
  constructor(
    private readonly url: string,
    private readonly token: string,
  ) {}

  /** One read-only SQL statement; the rows of its result. */
  async sql(query: string, params: unknown[] = []): Promise<unknown[][]> {
    return (await this.query(query, params)).rows;
  }

  /** One read-only SQL statement; its result with column names, and why Imladris cut it short, if it did. */
  async query(query: string, params: unknown[] = []): Promise<SqlResult> {
    return (await this.call("sql", { query, params })) as SqlResult;
  }

  async append(items: object[]): Promise<{ added: number; skipped: number }> {
    return (await this.call("append", { items })) as { added: number; skipped: number };
  }

  private async call(name: string, args: object): Promise<unknown> {
    const response = await fetch(this.url, {
      method: "POST",
      headers: { authorization: `Bearer ${this.token}`, "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
      signal: AbortSignal.timeout(30_000),
    });
    if (!response.ok) throw new Error(`Imladris answered ${name} with HTTP ${response.status}.`);
    const reply = (await response.json()) as { error?: { message?: string }; result?: { isError?: boolean; content?: { text?: string }[]; structuredContent?: unknown } };
    if (reply.error) throw new Error(`Imladris refused ${name}: ${reply.error.message ?? "JSON-RPC error"}.`);
    // A refused append can quote the items it got, so only a refused query, which holds no message, keeps its text.
    if (reply.result?.isError) throw new Error(`Imladris refused ${name}${name === "sql" ? `: ${reply.result.content?.[0]?.text ?? ""}` : "."}`);
    return reply.result?.structuredContent;
  }
}

/**
 * Copies every message of the user's stream to Imladris, oldest first: on start, everything after the newest message
 * Imladris holds, then each message once it is committed. The ChatGPT import follows the same way, after the stream.
 * `append` skips what Imladris already holds, so a send that fails halfway is sent again whole.
 */
export class Mirror {
  /** The newest message Imladris holds; read from Imladris at the first sync. */
  private sent: number | undefined;
  /** The newest message of the ChatGPT import Imladris holds; read from Imladris at the first sync. */
  private sentChatGPT: number | undefined;
  private running: Promise<void> | undefined;
  private again = false;

  constructor(
    private readonly threads: Threads,
    private readonly imladris: Imladris,
    private readonly chatgpt: ChatGPT | undefined,
  ) {}

  async start() {
    await this.threads.watch(await this.threads.stream(), async () => this.sync());
    setInterval(() => this.sync(), RETRY_MS).unref();
  }

  /** Run a sync, or one more after the current one, so a message committed during a send is not missed. */
  sync() {
    if (this.running) {
      this.again = true;
      return;
    }
    this.running = this.send()
      .catch((error: unknown) => {
        this.sent = undefined;
        this.sentChatGPT = undefined;
        // Messages never reach the log; errors name the step.
        console.error(`Copying messages to Imladris failed: ${error instanceof Error ? error.message : String(error)}`);
      })
      .finally(() => {
        this.running = undefined;
        if (this.again) {
          this.again = false;
          this.sync();
        }
      });
  }

  private async send() {
    const thread = await this.threads.stream();
    // Finrod's token reads only trusted rows, so the newest it sees may be older than the newest sent; Imladris skips
    // the rows sent again.
    if (this.sent === undefined) {
      const [[newest]] = (await this.imladris.sql("SELECT max(CAST(source_id AS INTEGER)) FROM items WHERE source = 'finrod' AND thread = ?", [String(thread)])) as [[number | null]];
      this.sent = newest ?? 0;
    }
    const fresh = ((await this.threads.messages(thread)) ?? []).filter((message) => message.id > this.sent! && message.text);
    for (let start = 0; start < fresh.length; start += BATCH) {
      const batch = fresh.slice(start, start + BATCH);
      await this.imladris.append(batch.map((message) => item(message, thread)));
      this.sent = batch.at(-1)!.id;
    }
    if (!this.chatgpt) return;
    if (this.sentChatGPT === undefined) {
      const [[newest]] = (await this.imladris.sql("SELECT max(CAST(source_id AS INTEGER)) FROM items WHERE source = ?", ["chatgpt"])) as [[number | null]];
      this.sentChatGPT = newest ?? 0;
    }
    for (let batch = this.chatgpt.after(this.sentChatGPT, BATCH); batch.length; batch = this.chatgpt.after(this.sentChatGPT, BATCH)) {
      const items = batch.filter((message) => message.text).map(importedItem);
      if (items.length) await this.imladris.append(items);
      this.sentChatGPT = batch.at(-1)!.id;
    }
  }
}

/** ChatGPT's answers are `other`: neither the owner nor Finrod wrote them, so they are not trusted as either. */
function importedItem(message: ImportedMessage & { conversation: string }) {
  return {
    source: "chatgpt",
    source_id: String(message.id),
    author: message.role === "user" ? "me" : "other",
    at: new Date(message.at).toISOString(),
    thread: message.conversation,
    title: message.title,
    text: message.text,
  };
}

function item(message: ChatMessage, thread: number) {
  return {
    source: "finrod",
    source_id: String(message.id),
    // An answer written from text by strangers is theirs as much as Finrod's, so it is never a trusted row.
    author: message.role === "user" ? "me" : message.tainted ? "other" : "finrod",
    at: new Date(message.at).toISOString(),
    thread: String(thread),
    text: message.text,
    raw: message,
  };
}
