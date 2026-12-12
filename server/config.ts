import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { canaryOf, type Canary } from "./canary.js";

export type Config = {
  readonly port: number;
  readonly dataDir: string;
  readonly profile: string;
  /** Where the chat's answers come from: OpenRouter, or the Claude Code login through pi-claude-directsdk. */
  readonly provider: Provider;
  readonly model: string;
  /** The most tokens of conversation the chat model reads; older messages leave its context, and it finds them in Imladris. */
  readonly contextTokens?: number;
  /** Script that prints the transcript of the audio file it is given; voice is off without it. */
  readonly transcribeCommand?: string;
  /** Secret the Matrix gateway, Finrod's only client, sends with every request. */
  readonly gatewayToken: string;
  /** Secrets added to every model's instructions, so their use reports a leaked prompt; none without `FINROD_CANARY_FILE`. */
  readonly canary?: Canary;
  /**
   * Imladris's MCP endpoint, Finrod's token there, which reads only what the user and Finrod wrote, and the library
   * token, which reads everything; without Imladris, Finrod remembers only what its context holds.
   */
  readonly imladris?: { readonly url: string; readonly token: string; readonly libraryToken?: string };
};

const MIN_CONTEXT_TOKENS = 64_000;
/** FINROD_CONTEXT_TOKENS when it is not set; a model with a smaller window compacts where pi-durable would. */
export const DEFAULT_CONTEXT_TOKENS = 150_000;
export const PROVIDERS = ["openrouter", "claude-directsdk"] as const;
export type Provider = (typeof PROVIDERS)[number];

/** Read and validate settings from the environment; throw with the setting name and the fix. */
export function loadConfig(env: NodeJS.ProcessEnv): Config {
  const port = Number(env.FINROD_PORT ?? "8787");
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`FINROD_PORT must be a TCP port number (1-65535); got "${env.FINROD_PORT}".`);
  }
  const provider = (env.FINROD_PROVIDER ?? "openrouter") as Provider;
  if (!PROVIDERS.includes(provider)) {
    throw new Error(`FINROD_PROVIDER must be one of ${PROVIDERS.join(", ")}; got "${env.FINROD_PROVIDER}".`);
  }
  if (provider === "openrouter" && !env.OPENROUTER_API_KEY) {
    throw new Error("OPENROUTER_API_KEY is not set. On the server, finrod-data.service reads it from the Proton Pass item finrod-llm-key; elsewhere, set it in the environment.");
  }
  const profile = env.FINROD_PROFILE ?? "default";
  if (!/^[a-z0-9-]+$/.test(profile)) {
    throw new Error(`FINROD_PROFILE must use lowercase letters, digits, and hyphens; got "${profile}".`);
  }
  const gatewayToken = env.FINROD_GATEWAY_TOKEN;
  if (!gatewayToken || !/^[A-Za-z0-9_-]{32,}$/.test(gatewayToken)) {
    throw new Error("FINROD_GATEWAY_TOKEN must be at least 32 letters, digits, '-', or '_'. Generate one with: openssl rand -hex 32");
  }
  const contextTokens = env.FINROD_CONTEXT_TOKENS === undefined ? undefined : Number(env.FINROD_CONTEXT_TOKENS);
  // Compaction keeps the newest 20,000 tokens and starts 32,768 tokens early, so a smaller cap would compact at every message.
  if (contextTokens !== undefined && (!Number.isInteger(contextTokens) || contextTokens < MIN_CONTEXT_TOKENS)) {
    throw new Error(`FINROD_CONTEXT_TOKENS must be a whole number of tokens, at least ${MIN_CONTEXT_TOKENS}; got "${env.FINROD_CONTEXT_TOKENS}".`);
  }
  let canary: Canary | undefined;
  if (env.FINROD_CANARY_FILE) {
    let text: string;
    try {
      text = readFileSync(env.FINROD_CANARY_FILE, "utf8").trim();
    } catch (error) {
      throw new Error(`FINROD_CANARY_FILE "${env.FINROD_CANARY_FILE}" is unreadable.`, { cause: error });
    }
    canary = canaryOf(text);
    if (!canary.parts.length) {
      throw new Error(`FINROD_CANARY_FILE "${env.FINROD_CANARY_FILE}" must hold a canary token of at least 16 characters with a digit, such as a Canarytokens URL or AWS key.`);
    }
  }
  const imladrisUrl = env.FINROD_IMLADRIS_URL;
  const imladrisToken = env.FINROD_IMLADRIS_TOKEN;
  if (!imladrisUrl !== !imladrisToken) {
    throw new Error("Set both FINROD_IMLADRIS_URL and FINROD_IMLADRIS_TOKEN, or neither: Finrod copies its messages to Imladris only with both.");
  }
  const libraryToken = env.FINROD_IMLADRIS_LIBRARY_TOKEN;
  if (libraryToken && !imladrisUrl) {
    throw new Error("FINROD_IMLADRIS_LIBRARY_TOKEN needs FINROD_IMLADRIS_URL and FINROD_IMLADRIS_TOKEN too.");
  }
  if (imladrisUrl && !URL.canParse(imladrisUrl)) {
    throw new Error(`FINROD_IMLADRIS_URL must be Imladris's MCP endpoint, such as http://host:8765/mcp; got "${imladrisUrl}".`);
  }
  return {
    port,
    model: env.FINROD_MODEL ?? (provider === "openrouter" ? "deepseek/deepseek-v4.1-flash-1017" : "sonnet"),
    ...(contextTokens === undefined ? {} : { contextTokens }),
    gatewayToken,
    ...(canary ? { canary } : {}),
    ...(imladrisUrl && imladrisToken ? { imladris: { url: imladrisUrl, token: imladrisToken, ...(libraryToken ? { libraryToken } : {}) } } : {}),
    ...(env.FINROD_TRANSCRIBE_COMMAND ? { transcribeCommand: resolve(env.FINROD_TRANSCRIBE_COMMAND) } : {}),
    dataDir: resolve(env.FINROD_DATA_DIR ?? ".finrod"),
    profile,
    provider,
  };
}
