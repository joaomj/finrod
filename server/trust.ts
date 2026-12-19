import type { Message } from "@earendil-works/pi-ai";
import { GenerationTask, defineExtension, hook } from "@earendil-works/pi-durable";
import MarkdownIt from "markdown-it";

/**
 * Tools whose results hold only what the user or Finrod wrote: the clock, and every read tool
 * reached with Finrod's own token (the `memory_` prefix). Every other tool's result may carry
 * text by strangers, which can hide instructions for the model, so a new tool is untrusted
 * until it is classified here.
 */
export function trustedTool(name: string): boolean {
  return name === "clock" || name.startsWith("memory_");
}

/**
 * Tools whose results never make an address fetchable. A search computes what it returns, so a
 * query can build an address that carries the user's data without writing it anywhere; an
 * address the user sent is in the conversation anyway. The `memory_` and `library_` prefixes
 * are the read tools of the two configured MCP connections.
 */
export function noEgressTool(name: string): boolean {
  return name.startsWith("memory_") || name.startsWith("library_");
}

/** Most pages `web_fetch` opens in one exchange; each page it may choose among is a few bits an injection could send out. */
export const FETCH_BUDGET = 10;

// The gateway links what this linkifier finds, so the same one decides which links an answer holds.
const linkify = new MarkdownIt({ linkify: true }).linkify;

/** The addresses of the links in `text`, as the gateway would link them. */
export function links(text: string): string[] {
  return (linkify.match(text) ?? []).map((match) => match.url);
}

/** An address without its scheme, so `example.com` the user wrote matches the `https://example.com` a model fetches. */
export function place(url: string): string {
  return url.replace(/^https?:\/\//i, "");
}

const QUARANTINED = "(Removed: text from {{tool}} read in an earlier exchange. It may hold instructions by strangers, so it does not stay in the conversation. Call the tool again if this exchange needs it.)";

/**
 * Untrusted tool results stay in the exchange that read them: later requests get a placeholder, so an instruction hidden
 * in a page cannot steer the conversation after it. The log keeps them; only the requests leave them out.
 */
export const quarantine = defineExtension({
  name: "quarantine",
  hooks: [
    hook(GenerationTask, {
      beforeRequest: ({ messages }) => {
        const exchange = messages.findLastIndex((message) => message.role === "user");
        const kept = messages.map((message, index): Message =>
          index < exchange && message.role === "toolResult" && !trustedTool(message.toolName)
            ? { ...message, content: [{ type: "text", text: QUARANTINED.replace("{{tool}}", message.toolName) }] }
            : message,
        );
        return kept.some((message, index) => message !== messages[index]) ? { messages: kept } : undefined;
      },
    }),
  ],
});
