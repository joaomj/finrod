import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import type { AssistantMessage, ImageContent, Model, TextContent, UserMessage } from "@earendil-works/pi-ai";
import { createModels, type Models } from "@earendil-works/pi-ai/models";
import { openrouterProvider } from "@earendil-works/pi-ai/providers/openrouter";
import {
  CompactionTask,
  GenerationTask,
  createRegistry,
  defineDoc,
  defineExtension,
  Harness,
  hook,
  type Conversation,
  type ConversationId,
  type ConversationView,
  type Cursor,
  type EntryId,
  type EntryRecord,
  type HarnessSettings,
  type LiveState,
  type Registry,
} from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { withCanary } from "./canary.js";
import { DEFAULT_CONTEXT_TOKENS, type Config } from "./config.js";
import { ChatGPT } from "./chatgpt.js";
import { clock } from "./clock.js";
import { Imladris, Mirror } from "./imladris.js";
import { remembering } from "./memory.js";
import { research } from "./research.js";
import { links, NO_EGRESS_TOOLS, place, quarantine, TRUSTED_TOOLS } from "./trust.js";
import { Voice } from "./voice.js";
import compactedPrompt from "./prompts/compacted.md";
import finrodPrompt from "./prompts/finrod.md";

/** Enough for a long answer with its reasoning. */
const MAX_OUTPUT_TOKENS = 32_000;

/**
 * OpenRouter, with every request routed only to endpoints that retain no prompts and do not collect data. The account's
 * privacy settings apply as well; these hold even if the account's are loosened. Each request asks for at most
 * MAX_OUTPUT_TOKENS: left unset, pi-ai asks for the model's whole output limit (393,216 tokens for DeepSeek V4.1 Flash),
 * and OpenRouter refuses that up front on a key with a spend limit.
 */
/**
 * OpenRouter chat models that pi-ai's catalog lacks, with OpenRouter's limits and prices and the request format of
 * their siblings there. A model pi-ai lists keeps pi-ai's entry.
 */
const MISSING_MODELS: Model<"openai-completions">[] = [
  {
    type: "chat",
    id: "google/gemini-helium",
    name: "Google: Gemini Helium",
    api: "openai-completions",
    baseUrl: "https://openrouter.ai/api/v1",
    provider: "openrouter",
    reasoning: true,
    thinkingLevelMap: { off: null, minimal: null, low: "low", medium: "medium", high: "high", xhigh: null, max: null },
    input: ["text", "image"],
    inputLimits: { images: { resize: { maxWidth: 2000, maxHeight: 2000, maxBytes: 4_718_592, jpegQuality: 80 } } },
    cost: { input: 1.5, output: 7.5, cacheRead: 0.075, cacheWrite: 0 },
    contextWindow: 1_048_576,
    maxTokens: 65_536,
    compat: { supportsDeveloperRole: false, thinkingFormat: "openrouter", supportsStrictMode: true, sendSessionAffinityHeaders: true },
  },
  {
    type: "chat",
    id: "deepseek/deepseek-v4.1-flash-1214",
    name: "DeepSeek: DeepSeek V4.1 Flash 1214",
    api: "openai-completions",
    baseUrl: "https://openrouter.ai/api/v1",
    provider: "openrouter",
    reasoning: true,
    thinkingLevelMap: { off: "none", minimal: null, low: "low", medium: null, high: "high", xhigh: null, max: "max" },
    input: ["text", "image"],
    inputLimits: { images: { resize: { maxWidth: 2000, maxHeight: 2000, maxBytes: 4_718_592, jpegQuality: 80 } } },
    cost: { input: 0.15, output: 0.6, cacheRead: 0.003, cacheWrite: 0 },
    contextWindow: 1_048_576,
    maxTokens: 393_216,
    compat: { supportsDeveloperRole: false, thinkingFormat: "openrouter", supportsStrictMode: true, sendSessionAffinityHeaders: true, requiresReasoningContentOnAssistantMessages: true },
  },
  {
    type: "chat",
    id: "meta/muse-ember-1.1",
    name: "Meta: Muse Ember 1.1",
    api: "openai-completions",
    baseUrl: "https://openrouter.ai/api/v1",
    provider: "openrouter",
    reasoning: true,
    thinkingLevelMap: { off: null, minimal: "minimal", low: "low", medium: "medium", high: "high", xhigh: "xhigh", max: "max" },
    input: ["text", "image"],
    inputLimits: { images: { resize: { maxWidth: 2000, maxHeight: 2000, maxBytes: 4_718_592, jpegQuality: 80 } } },
    cost: { input: 0.07, output: 0.35, cacheRead: 0.002, cacheWrite: 0 },
    contextWindow: 1_048_576,
    maxTokens: 943_718,
    compat: { supportsDeveloperRole: false, thinkingFormat: "openrouter", supportsStrictMode: true, sendSessionAffinityHeaders: true },
  },
];

function privateOpenRouter(): ReturnType<typeof openrouterProvider> {
  const openrouter = openrouterProvider();
  const withMissing = <T extends { id: string; type?: string }>(models: readonly T[]): readonly T[] => [
    ...models,
    ...(MISSING_MODELS as unknown as T[]).filter((extra) => !models.some((model) => (model.type ?? "chat") === "chat" && model.id === extra.id)),
  ];
  const restrict = <T extends { maxTokens?: number; onPayload?: (payload: unknown, model: never) => unknown }>(options: T | undefined): T =>
    ({
      ...options,
      maxTokens: Math.min(options?.maxTokens ?? MAX_OUTPUT_TOKENS, MAX_OUTPUT_TOKENS),
      onPayload: async (payload: unknown, model: never) => {
        const body = ((await options?.onPayload?.(payload, model)) ?? payload) as { provider?: object };
        return { ...body, provider: { ...body.provider, zdr: true, data_collection: "deny" } };
      },
    }) as T;
  return {
    ...openrouter,
    getModels: () => withMissing(openrouter.getModels()),
    getAllModels: () => withMissing(openrouter.getAllModels?.() ?? openrouter.getModels()),
    stream: (model, context, options) => openrouter.stream(model, context, restrict(options)),
    streamSimple: (model, context, options) => openrouter.streamSimple(model, context, restrict(options)),
  };
}

/** Finrod's own index of conversations, newest first. The newest one is the user's stream. */
const ConversationIndex = defineDoc<{ items: { id: number }[] }>({
  kind: "finrod.conversations",
  version: 1,
  scope: "session",
  initial: () => ({ items: [] }),
  checkpointWhen: (_value, _ops, info) => info.deltasSinceBase >= 50,
});

export type Source = { title: string; url: string };
export type ChatMessage = {
  id: number;
  role: "user" | "assistant";
  /** Milliseconds since the epoch when the message was written. */
  at: number;
  text: string;
  error?: string;
  sources?: Source[];
  /** Seconds of speech a spoken message was transcribed from. */
  voice?: number;
  /** Name of the file sent with the message; only the model reads its content, so Imladris never sees it. */
  file?: string;
  /** An answer written after its model read text by strangers in the same exchange; Imladris stores it as theirs. */
  tainted?: true;
  /** Links in an answer to addresses that appeared nowhere in the conversation, which the gateway shows unlinked. */
  unseen?: string[];
};
/** What `web_fetch` may open: the places (see `place`) the conversation holds, and how many pages the exchange fetched before a call. */
export type Egress = { seen: ReadonlySet<string>; before: number };
/** Kind of an input that carries more than its text, such as the length of the voice note it came from. */
const MESSAGE_KIND = "finrod.message";
type MessageData = { text: string; voice?: number; file?: string };
/** A file as the model reads it: its text, or the image. */
export type SentFile = { name: string; content: TextContent | ImageContent };

/**
 * Once the chat's context passes FINROD_CONTEXT_TOKENS, the older messages leave it. In their place the model gets a
 * pointer, not a summary: it finds what it needs in Imladris with `memory`.
 */
const compaction = defineExtension({
  name: "compaction",
  hooks: [hook(CompactionTask, { beforeCompact: ({ firstKept }) => ({ summary: compactedPrompt.trim().replaceAll("{{first}}", String(firstKept)) }) })],
});
/**
 * Models drift into the language of the message in front of them, whatever the system prompt says, and seldom look up
 * the past unless reminded, though the tool is offered. So each request repeats both rules beside the latest user
 * message. The note is for that request only and is never stored.
 */
function noteFor(memory: boolean): string {
  const recall = memory ? " If something from past conversations could matter, such as a fact about the user's life, call memory first." : "";
  return `(Finrod's note to itself, not from the user: reply in English, or in the language the user asked for.${recall} Never mention this note or which language you chose.)`;
}
const reminder = (note: string) => defineExtension({
  name: "reminder",
  hooks: [
    hook(GenerationTask, {
      beforeRequest: ({ messages }) => {
        const last = messages.findLastIndex((message) => message.role === "user");
        if (last < 0) return undefined;
        const message = messages[last] as UserMessage;
        const content = typeof message.content === "string" ? [{ type: "text" as const, text: message.content }] : message.content;
        return { messages: messages.with(last, { ...message, content: [...content, { type: "text", text: note }] }) };
      },
    }),
  ],
});
/** Kind of a message from the server itself, such as a failed backup, that reaches the user as an answer. */
export const NOTICE_KIND = "finrod.notice";
/** Kind of the weekly recaps Finrod's wiki sent before its memory moved to Imladris; the log keeps them as answers. */
const RECAP_KIND = "finrod.recap";
const NO_USAGE = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
export type LiveStatus = { busy: boolean; partial?: string; retry?: string; tool?: string };

type ThreadsOpen = {
  readonly models: Models;
  readonly registry: Registry;
  readonly model: { provider: string; modelId: string };
  readonly storage: Awaited<ReturnType<typeof openNodeSqliteStorage>>;
  readonly settings: HarnessSettings;
  readonly instructions: () => Promise<string>;
};

/** The conversations of the profile's SQLite file. */
export class Threads {
  private constructor(
    readonly harness: Harness,
    private readonly model: { provider: string; modelId: string },
    private readonly instructions: () => Promise<string>,
  ) {}

  private creating: Promise<number> | undefined;
  private readonly histories = new Map<number, History>();

  static async open(open: ThreadsOpen): Promise<Threads> {
    const harness = await Harness.open(open.storage, { models: open.models, registry: open.registry, settings: open.settings }, context);
    harness.resume();
    return new Threads(harness, open.model, open.instructions);
  }

  /** Settles when the store closes; `failed` means the process must restart. */
  get closed() {
    return this.harness.closed;
  }

  close() {
    return this.harness.close(context);
  }

  /** The user's stream: the newest conversation, created on first use. */
  async stream(): Promise<number> {
    const items = (await this.harness.snapshot(ConversationIndex, context))?.items ?? [];
    if (items[0]) return items[0].id;
    this.creating ??= this.create().finally(() => {
      this.creating = undefined;
    });
    return this.creating;
  }

  private async create(): Promise<number> {
    const instructions = await this.instructions();
    const conversation = await this.harness.createConversation(
      {
        ownership: { kind: "ownerless" },
        agent: { model: this.model, instructions },
        init: async (tx, id) => {
          (await tx.doc(ConversationIndex)).items.unshift({ id });
        },
      },
      context,
    );
    return conversation.id;
  }

  /**
   * Admit a message; a repeated `requestId` returns the original submission instead of sending twice. A conversation
   * keeps the model and instructions it was created with, so changed ones are written to it here.
   */
  async send(id: number, text: string, requestId: string, extra: { voice?: number | undefined; file?: SentFile | undefined } = {}): Promise<boolean> {
    const conversation = await this.harness.conversation(id as ConversationId, context);
    if (!conversation) return false;
    const instructions = await this.instructions();
    const agent = await conversation.agent(context);
    const sameModel = agent.model?.provider === this.model.provider && agent.model.modelId === this.model.modelId;
    if (!sameModel || agent.instructions !== instructions) {
      await conversation.configure({ model: this.model, instructions }, context);
    }
    const { voice, file } = extra;
    const content = file ? [file.content, ...(text ? [{ type: "text" as const, text }] : [])] : text;
    const data: MessageData = { text, ...(voice === undefined ? {} : { voice }), ...(file ? { file: file.name } : {}) };
    const entry = voice === undefined && !file ? {} : { entry: { kind: MESSAGE_KIND, data } };
    await conversation.submit({ type: "input", content, requestId, ...entry }, context);
    return true;
  }

  /**
   * Write `text` to the user's stream as an answer of kind `kind`; the gateway delivers it, and the chat model reads it
   * with what follows. A repeated `requestId` writes nothing more.
   */
  async note(kind: string, text: string, requestId: string): Promise<void> {
    const message: AssistantMessage = { role: "assistant", content: [{ type: "text", text }], api: "finrod", provider: "finrod", model: kind, usage: NO_USAGE, stopReason: "stop", timestamp: Date.now() };
    const stream = await this.harness.conversation((await this.stream()) as ConversationId, context);
    await stream!.submit({ type: "write", entry: { kind, model: [message], data: { text, at: message.timestamp } }, requestId }, context);
  }

  /** The answers in one conversation after entry `after`, oldest first. */
  async answersAfter(id: number, after: number): Promise<ChatMessage[] | undefined> {
    return (await this.messages(id))?.filter((message) => message.role === "assistant" && message.id > after);
  }

  /** What tool call `callId` of conversation `id` may fetch. */
  async egress(id: number, callId: string): Promise<Egress> {
    const conversation = await this.harness.conversation(id as ConversationId, context);
    if (!conversation) throw new Error(`Conversation ${id} is missing.`);
    await this.history(conversation);
    return this.histories.get(conversation.id)!.transcript.egress(callId);
  }

  /** Every message of one conversation, also those compaction took out of the model's context. */
  async messages(id: number): Promise<ChatMessage[] | undefined> {
    const conversation = await this.harness.conversation(id as ConversationId, context);
    return conversation && this.history(conversation);
  }

  /** Every message of one conversation, also those compaction took out of the model's context, and whether Finrod is answering. */
  async activity(id: number): Promise<{ messages: ChatMessage[]; busy: boolean }> {
    const conversation = await this.harness.conversation(id as ConversationId, context);
    if (!conversation) throw new Error(`Conversation ${id} is missing.`);
    const view = await conversation.viewState(context);
    const busy = liveOf(view.value).busy;
    view.dispose();
    return { messages: await this.history(conversation), busy };
  }

  /**
   * The conversation's messages from its whole log, not the view, which holds only what the model still sees. Entries
   * never change, so each one is read once and later calls read only the newer ones.
   */
  private async history(conversation: Conversation): Promise<ChatMessage[]> {
    let history = this.histories.get(conversation.id);
    if (!history) this.histories.set(conversation.id, (history = new History()));
    const read = history.reading.then(() => history.extend(conversation));
    history.reading = read.catch(() => {});
    await read;
    return [...history.transcript.messages];
  }

  /** Follow one conversation; `onView` gets the current view, then every committed change. */
  async watch(id: number, onView: (view: ConversationView) => Promise<void>): Promise<(() => Promise<unknown>) | undefined> {
    const conversation = await this.harness.conversation(id as ConversationId, context);
    if (!conversation) return undefined;
    const watch = await conversation.watch(context);
    await onView(watch.value);
    watch.start(async (view) => onView(view));
    return () => watch.stop();
  }
}

/** The messages of one conversation's log read so far; reads run one at a time. */
class History {
  readonly transcript = new Transcript();
  reading = Promise.resolve();
  private after = 0;

  async extend(conversation: Conversation) {
    const query = { minEntryId: (this.after + 1) as EntryId, order: "ascending" as const };
    for (let cursor: Cursor | undefined; ; ) {
      const page = await conversation.entries(query, 200, cursor, context);
      for (const entry of page.items) {
        this.transcript.add(entry);
        this.after = entry.id;
      }
      if (!page.next) return;
      cursor = page.next;
    }
  }
}

/** Everything the HTTP layer needs: the conversations, voice, and the gateway's delivery cursor. */
export class Chat {
  private constructor(
    readonly threads: Threads,
    readonly voice: Voice,
    /** Whether FINROD_MODEL reads images; without it, an image would reach the model as nothing. */
    readonly readsImages: boolean,
    private readonly cursorPath: string,
  ) {}

  /**
   * The answers the gateway has not acknowledged, in the user's stream. The cursor lives here, so the gateway keeps
   * no state and a restart sends nothing twice once acknowledged.
   */
  async gatewayAnswers(): Promise<{ conversation: number; answers: ChatMessage[] }> {
    const conversation = await this.threads.stream();
    return { conversation, answers: (await this.threads.answersAfter(conversation, await this.gatewayCursor())) ?? [] };
  }

  /** Mark every answer up to entry `id` as delivered. The cursor only moves forward. */
  async acknowledge(id: number): Promise<void> {
    if (id <= (await this.gatewayCursor())) return;
    await writeFile(`${this.cursorPath}.tmp`, JSON.stringify({ after: id }), { mode: 0o600 });
    await rename(`${this.cursorPath}.tmp`, this.cursorPath);
  }

  private async gatewayCursor(): Promise<number> {
    try {
      return (JSON.parse(await readFile(this.cursorPath, "utf8")) as { after: number }).after;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return 0;
      throw new Error(`Reading the gateway cursor ${this.cursorPath} failed.`, { cause: error });
    }
  }

  static async open(config: Config): Promise<Chat> {
    const { threads, imladris, readsImages, dir } = await openThreads(config);
    const voice = await Voice.open(join(dir, "voice"), config.transcribeCommand);
    if (imladris) await new Mirror(threads, imladris, ChatGPT.open(join(dir, "chatgpt", "chatgpt.sqlite"))).start();
    return new Chat(threads, voice, readsImages, join(dir, "gateway-cursor.json"));
  }

  /** Settles when the store closes; `failed` means the process must restart. */
  get closed() {
    return this.threads.closed;
  }

  close() {
    return this.threads.close();
  }
}

/**
 * The profile's conversations with the chat model and its tools, without voice and without the copy to Imladris, which
 * `Chat.open` adds. Its `memory` and `library` tools only read Imladris.
 */
export async function openThreads(config: Config): Promise<{ threads: Threads; imladris: Imladris | undefined; readsImages: boolean; dir: string }> {
  const models = createModels();
  models.setProvider(privateOpenRouter());
  const chatModel = models.getModel("openrouter", config.model);
  if (!chatModel) {
    throw new Error(`FINROD_MODEL "${config.model}" is not in Finrod's OpenRouter catalog. Set it to a model ID that pi-ai lists, or add the model to MISSING_MODELS in server/chat.ts.`);
  }
  if (config.contextTokens !== undefined && config.contextTokens > chatModel.contextWindow) {
    throw new Error(`FINROD_CONTEXT_TOKENS ${config.contextTokens} is more than the ${chatModel.contextWindow} tokens FINROD_MODEL "${config.model}" can read. Set it to ${chatModel.contextWindow} or less.`);
  }
  const contextTokens = config.contextTokens ?? (chatModel.contextWindow > DEFAULT_CONTEXT_TOKENS ? DEFAULT_CONTEXT_TOKENS : undefined);
  const dir = join(config.dataDir, "profiles", config.profile);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const registry = createRegistry();
  // `web_fetch` asks `threads`, which opens below, what the conversation has seen.
  let threads: Threads | undefined;
  const egress = (id: number, callId: string) => threads!.egress(id, callId);
  const { imladris: store } = config;
  const imladris = store && new Imladris(store.url, store.token);
  const chatting = [
    research(config.canary, egress),
    ...(imladris ? [remembering(imladris, store.libraryToken ? new Imladris(store.url, store.libraryToken) : undefined)] : []),
    clock(),
    compaction,
    reminder(noteFor(imladris !== undefined)),
    quarantine,
  ];
  for (const extension of chatting) registry.install(extension);
  const model = { provider: "openrouter", modelId: config.model };
  threads = await Threads.open({
    models,
    registry,
    model,
    storage: await openNodeSqliteStorage(join(dir, "finrod.sqlite")),
    // pi-durable compacts at the model's window less `reserveTokens`, so this moves that point to FINROD_CONTEXT_TOKENS.
    settings: {
      extensions: chatting,
      ...(contextTokens === undefined ? {} : { compaction: { modelOverrides: { [`openrouter/${config.model}`]: { reserveTokens: chatModel.contextWindow - contextTokens } } } }),
    },
    instructions: async () => withCanary(finrodPrompt.trim(), config.canary),
  });
  return { threads, imladris, readsImages: chatModel.input.includes("image"), dir };
}

/** Web tools whose results carry the pages an answer rests on. */
const RESEARCH_TOOLS = new Set(["web_search", "web_fetch"]);
const MAX_SOURCES = 6;

/** Page titles and URLs from one tool result, in the order Exa listed them. */
function sourcesFrom(text: string): Source[] {
  const sources: Source[] = [];
  let title: string | undefined;
  for (const line of text.split("\n")) {
    const named = /^Title:\s*(\S.*)$/.exec(line);
    if (named) title = named[1]!.trim();
    const addressed = /^URL:\s*(\S+)\s*$/.exec(line);
    if (addressed) {
      const url = addressed[1]!;
      // Exa prints "N/A" for a page it has no title for; the address is then the best label.
      sources.push({ title: !title || title === "N/A" ? url : title, url });
      title = undefined;
    }
  }
  return sources;
}

/** The messages of a log, folded from its entries oldest first. */
class Transcript {
  readonly messages: ChatMessage[] = [];
  // Sources are attached by Finrod from the tool results, not asked of the model.
  private found: Source[] = [];
  // Addresses the user sent or a web tool returned before the model wrote them. One the model wrote first, such as one it
  // made up to carry the user's data, stays unseen when a tool echoes it back, as a refusal or a search does, also
  // with text glued to its end or cut from it.
  private readonly seen = new Set<string>();
  private readonly written = new Set<string>();
  // Since the user's latest message: whether a tool returned text by strangers, and the pages each web_fetch call asked for.
  private tainted = false;
  private fetches: { callId: string; pages: number }[] = [];

  egress(callId: string): Egress {
    const index = this.fetches.findIndex((call) => call.callId === callId);
    const before = (index < 0 ? this.fetches : this.fetches.slice(0, index)).reduce((sum, call) => sum + call.pages, 0);
    return { seen: this.seen, before };
  }

  private see(text: string, from: "user" | "tool") {
    for (const url of links(text).map(place)) {
      const echoed = [...this.written].some((written) => url.startsWith(written) || written.startsWith(url));
      if (from === "user" || !echoed) this.seen.add(url);
    }
  }

  private exchange(text: string) {
    this.found = [];
    this.tainted = false;
    this.fetches = [];
    this.see(text, "user");
  }

  add(entry: EntryRecord) {
    const message = entry.model?.[0];
    if (entry.kind === "pi.tool-result" && message?.role === "toolResult") {
      const text = message.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n");
      if (!NO_EGRESS_TOOLS.has(message.toolName)) this.see(text, "tool");
      if (!TRUSTED_TOOLS.has(message.toolName)) this.tainted = true;
      if (RESEARCH_TOOLS.has(message.toolName) && !message.isError) this.found.push(...sourcesFrom(text));
    } else if (entry.kind === RECAP_KIND || entry.kind === NOTICE_KIND) {
      const { text, at } = entry.data as { text: string; at: number };
      this.messages.push({ id: entry.id, role: "assistant", at, text });
    } else if (entry.kind === MESSAGE_KIND) {
      const data = entry.data as MessageData;
      this.exchange(data.text);
      const extra = { ...(data.voice === undefined ? {} : { voice: data.voice }), ...(data.file === undefined ? {} : { file: data.file }) };
      this.messages.push({ id: entry.id, role: "user", at: message?.timestamp ?? 0, text: data.text, ...extra });
    } else if (entry.kind === "pi.user" && message?.role === "user") {
      this.exchange(userText(message));
      this.messages.push({ id: entry.id, role: "user", at: message.timestamp, text: userText(message) });
    } else if (entry.kind === "pi.assistant" && message?.role === "assistant") {
      for (const part of message.content) {
        const written = part.type === "text" ? part.text : part.type === "toolCall" ? JSON.stringify(part.arguments) : "";
        for (const url of links(written)) this.written.add(place(url));
        if (part.type === "toolCall" && part.name === "web_fetch") {
          const urls = (part.arguments as { urls?: unknown }).urls;
          this.fetches.push({ callId: part.id, pages: Array.isArray(urls) ? urls.length : 0 });
        }
      }
      // Text written just before a lookup ("Let me check.") is not an answer; the answer follows the tool's result.
      const searching = message.content.some((part) => part.type === "toolCall");
      const text = searching ? "" : assistantText(message);
      const error =
        message.stopReason === "error"
          ? modelErrorText(message.errorMessage ?? "The model returned an error.")
          : message.stopReason === "aborted"
            ? "Interrupted."
            : undefined;
      if (!text && !error) return;
      const sources = answerSources(this.found);
      this.found = [];
      const unseen = [...new Set(links(text).filter((url) => !this.seen.has(place(url))))];
      this.messages.push({
        id: entry.id,
        role: "assistant",
        at: message.timestamp,
        text,
        ...(error ? { error } : {}),
        ...(sources.length ? { sources } : {}),
        ...(this.tainted ? { tainted: true as const } : {}),
        ...(unseen.length ? { unseen } : {}),
      });
    }
  }
}

/**
 * A provider failure as the user reads it. pi-ai formats an HTTP failure as "<status>: <body>" (or "<prefix>
 * (<status>): <body>"), so the status names the cause: no credit, a refused key, a rate limit, or a server error
 * each needs a different action from the user, and none of them is fixed by sending the message again at once.
 */
function modelErrorText(raw: string): string {
  const status = /(?:^(\d{3})\b|\((\d{3})\))/.exec(raw)?.slice(1).find(Boolean);
  if (status === "402" || /insufficient credits/i.test(raw)) return "Out of OpenRouter credit, so I could not answer. Top up the OpenRouter credits, then send the message again. (402)";
  if (status === "401" || status === "403") return `OpenRouter refused the API key, so I could not answer. Check the key that Finrod sends. (${status})`;
  if (status === "429") return "OpenRouter is rate limiting requests, so I could not answer. Wait a moment, then send the message again. (429)";
  if (status?.startsWith("5")) return `OpenRouter had a server error, so I could not answer. Send the message again in a bit. (${status})`;
  if (/fetch failed|network|ECONN|ETIMEDOUT|ENOTFOUND|socket/i.test(raw)) return "Could not reach OpenRouter, so I could not answer. Check the connection, then send the message again.";
  return raw;
}

export function liveOf(view: ConversationView): LiveStatus {
  const live = view.docs["pi.live"] as LiveState | undefined;
  const partial = live?.generation?.message ? assistantText(live.generation.message as AssistantMessage) : undefined;
  const retry = live?.generation?.retry?.error;
  const tool = live?.tools?.find((slot) => slot.status !== "done")?.name;
  return {
    busy: live?.run !== undefined,
    ...(partial ? { partial } : {}),
    ...(retry ? { retry } : {}),
    ...(tool ? { tool } : {}),
  };
}

/** The pages used for one answer, one entry per URL, in the order the tools returned them. */
function answerSources(found: Source[]): Source[] {
  const seen = new Set<string>();
  const sources: Source[] = [];
  for (const source of found) {
    if (seen.has(source.url)) continue;
    seen.add(source.url);
    sources.push(source);
    if (sources.length === MAX_SOURCES) break;
  }
  return sources;
}

function userText(message: UserMessage): string {
  if (typeof message.content === "string") return message.content;
  return message.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n");
}

function assistantText(message: AssistantMessage): string {
  return withoutDashes(message.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join(""));
}

/**
 * `text` with its em and en dashes turned into commas and hyphens, outside code. Models use dashes whatever the prompt
 * says, and the user reads them as a sign of machine writing.
 */
function withoutDashes(text: string): string {
  // Odd parts are code: a fenced block, open until the end while it streams, or an inline span.
  return text
    .split(/(```[^]*?(?:```|$)|`[^`\n]*`)/)
    .map((part, index) =>
      index % 2
        ? part
        : part
            .replace(/^([ \t]*)[—–][ \t]+/gm, "$1- ")
            .replace(/[ \t]*—[ \t]*|[ \t]+–[ \t]+/g, ", ")
            .replaceAll("–", "-"),
    )
    .join("");
}
