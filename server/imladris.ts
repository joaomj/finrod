import { readFile, rename, writeFile } from "node:fs/promises";
import type { ChatMessage, Threads } from "./chat.js";
import type { ChatGPT, ImportedMessage } from "./chatgpt.js";
import { appendTool, type McpConnection } from "./mcp.js";

/** Messages per append call; the first sync sends the whole log. */
const BATCH = 200;
/** How often a sync runs without a new message, so one that failed is sent again. */
const RETRY_MS = 60_000;

/** Where the mirror's watermarks live: what each kind of message the server has acknowledged. */
type MirrorState = { threads: Record<string, number>; chatgpt: number };

/**
 * Copies every message of the user's stream to the configured MCP store, oldest first: on
 * start, everything after the watermark Finrod itself persisted, then each message once it is
 * committed. The ChatGPT import follows the same way, after the stream. The store is reached
 * only through MCP, by a batch-append tool Finrod finds in its `tools/list` by what it
 * advertises; Finrod asks the server nothing about its storage. The watermark is Finrod's own
 * state, advanced only after the server acknowledges a batch, and the store's append is
 * idempotent, so a lost watermark or a crash between acknowledge and save only resends.
 */
export class Mirror {
  private state: MirrorState | undefined;
  private running: Promise<void> | undefined;
  private again = false;
  /** The append tool's advertised name, found once and reused until the store refuses or drops it. */
  private appendToolName: string | undefined;

  constructor(
    private readonly threads: Threads,
    private readonly store: McpConnection,
    private readonly chatgpt: ChatGPT | undefined,
    /** Finrod's own file holding the watermarks, beside its other state. */
    private readonly statePath: string,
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
        // Messages never reach the log; errors name the step.
        console.error(`Copying messages to the MCP store failed: ${error instanceof Error ? error.message : String(error)}`);
      })
      .finally(() => {
        this.running = undefined;
        if (this.again) {
          this.again = false;
          this.sync();
        }
      });
  }

  private async loadState(): Promise<MirrorState> {
    if (this.state) return this.state;
    try {
      const parsed = JSON.parse(await readFile(this.statePath, "utf8")) as Partial<MirrorState>;
      this.state = { threads: parsed.threads ?? {}, chatgpt: parsed.chatgpt ?? 0 };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") this.state = { threads: {}, chatgpt: 0 };
      else throw new Error(`reading the mirror state ${this.statePath} failed`, { cause: error });
    }
    return this.state;
  }

  private async saveState(): Promise<void> {
    const state = await this.loadState();
    await writeFile(`${this.statePath}.tmp`, JSON.stringify(state), { mode: 0o600 });
    await rename(`${this.statePath}.tmp`, this.statePath);
  }

  /** Append one batch through whichever idempotent batch tool the server advertises. */
  private async append(items: object[]): Promise<void> {
    if (!items.length) return;
    for (let attempt = 0; ; attempt++) {
      const name = this.appendToolName ?? (await this.discoverAppendTool());
      let result;
      try {
        result = await this.store.call(name, { items });
      } catch (error) {
        // The store may have renamed its tool or restarted under a new offer; find it again and retry once.
        this.appendToolName = undefined;
        if (attempt === 0) continue;
        throw error;
      }
      if (result.isError) {
        this.appendToolName = undefined;
        if (attempt === 0) continue;
        // A refused append can quote the items it was sent, so the refusal itself stays out of the log.
        throw new Error(`the MCP store refused ${name}`);
      }
      const structured = result.structuredContent as { added?: unknown; skipped?: unknown } | undefined;
      if (typeof structured?.added !== "number" || typeof structured?.skipped !== "number") {
        throw new Error(`the MCP store's ${name} answered without added/skipped counts`);
      }
      return;
    }
  }

  /** Find the one idempotent batch-append tool by what it advertises, and remember its name. */
  private async discoverAppendTool(): Promise<string> {
    const { tools } = await this.store.listTools();
    const tool = appendTool(tools);
    if (!tool) {
      throw new Error(
        `the MCP store (${this.store.label}) offers no idempotent batch-append tool; it offers: ${tools.map((offered) => offered.name).join(", ") || "nothing"}`,
      );
    }
    this.appendToolName = tool.name;
    return tool.name;
  }

  private async send() {
    const state = await this.loadState();
    const thread = await this.threads.stream();
    const sent = state.threads[String(thread)] ?? 0;
    const fresh = ((await this.threads.messages(thread)) ?? []).filter((message) => message.id > sent && message.text);
    for (let start = 0; start < fresh.length; start += BATCH) {
      const batch = fresh.slice(start, start + BATCH);
      await this.append(batch.map((message) => item(message, thread)));
      state.threads[String(thread)] = batch.at(-1)!.id;
      await this.saveState();
    }
    if (!this.chatgpt) return;
    for (let batch = this.chatgpt.after(state.chatgpt, BATCH); batch.length; batch = this.chatgpt.after(state.chatgpt, BATCH)) {
      const items = batch.filter((message) => message.text).map(importedItem);
      if (items.length) await this.append(items);
      state.chatgpt = batch.at(-1)!.id;
      await this.saveState();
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
