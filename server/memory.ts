import { defineExtension, defineTool } from "@earendil-works/pi-durable";
import { toLlmContent, type Tool } from "@earendil-works/pi-mcp";
import type { TSchema } from "@earendil-works/pi-ai";
import { McpConnection, readTools } from "./mcp.js";

/** The MCP input schema as pi-ai expects it: the server's schema, without its `$schema` claim. */
function parameters(tool: Tool): TSchema {
  const schema = { ...tool.inputSchema };
  delete schema.$schema;
  if (schema.type === undefined) schema.type = "object";
  return schema as TSchema;
}

/** One discovered read tool, exposed to the model under the connection's prefix. */
function passthrough(prefix: string, connection: McpConnection, tool: Tool) {
  const name = `${prefix}_${tool.name}`;
  return defineTool({
    name,
    description: tool.description ?? tool.title ?? tool.name,
    parameters: parameters(tool),
    replay: "safe",
    execute: async (args, _api, context) => {
      try {
        const result = await connection.call(tool.name, (args ?? {}) as Record<string, unknown>, context.abortSignal);
        // A refusal is the model's to correct with better arguments, so it comes back as output, not a dead turn.
        return { output: toLlmContent(result) };
      } catch (error) {
        const cause = error instanceof Error ? error.message : String(error);
        console.error(`${name} could not reach its MCP server (${connection.label}): ${cause}`);
        return { output: [{ type: "text" as const, text: `${name} is unavailable: its MCP server (${connection.label}) could not be reached. The cause is in Finrod's log.` }] };
      }
    },
  });
}

/** How often tool discovery runs again, so a server that was down at start gains its tools without a restart. */
const DISCOVERY_RETRY_MS = 60_000;

type MemoryExtension = ReturnType<typeof defineExtension>;

/** One configured token's discovered read tools, kept from the last answer its server gave. */
type Source = { prefix: string; connection: McpConnection; reads: Tool[]; failed: boolean; announced: string | undefined };

/**
 * The model's memory of past conversations: whatever read tools the MCP server behind each
 * configured token offers, exposed verbatim under a prefix. The `memory_` prefix reads with
 * Finrod's own token, which sees only trusted rows; `library_` reads with the second token,
 * which sees everything including text by strangers. Finrod knows neither the server's tools
 * nor its storage until the server answers `tools/list`. Discovery runs once before start and
 * then every minute: a server that was down gains its tools when it answers, a renamed tool
 * replaces the old offer, and a server that stops answering keeps its last offer (its calls
 * then report unavailable). The recall reminder's search tool is a `memory_` tool only, never
 * a `library_` one, whatever the library server offers.
 */
export class MemoryTools {
  searchTool: string | undefined;
  extension: MemoryExtension = defineExtension({ name: "memory", tools: [] });
  private readonly sources: Source[];
  private signature = "";
  private discovering: Promise<void> | undefined;

  constructor(
    memory: McpConnection,
    library: McpConnection | undefined,
    /** Publishes a changed tool offer to the registry, in place of the previous one. */
    private readonly onUpdate: (extension: MemoryExtension) => void,
  ) {
    this.sources = [
      { prefix: "memory", connection: memory, reads: [], failed: false, announced: undefined },
      ...(library ? [{ prefix: "library", connection: library, reads: [], failed: false, announced: undefined } satisfies Source] : []),
    ];
  }

  /** Ask every source for its tools, in parallel; publish the offer if it changed. */
  async discover(): Promise<void> {
    if (this.discovering) return this.discovering;
    const run = (async () => {
      await Promise.all(this.sources.map((source) => this.discoverFrom(source)));
      const tools = this.sources.flatMap((source) => source.reads.map((tool) => passthrough(source.prefix, source.connection, tool)));
      const signature = JSON.stringify(tools.map((tool) => [tool.name, tool.description, tool.parameters]));
      if (signature === this.signature) return;
      this.signature = signature;
      this.extension = defineExtension({ name: "memory", tools });
      this.searchTool = tools.find((tool) => tool.name.startsWith("memory_") && tool.name.toLowerCase().includes("search"))?.name;
      this.onUpdate(this.extension);
    })();
    this.discovering = run;
    try {
      await run;
    } finally {
      if (this.discovering === run) this.discovering = undefined;
    }
  }

  /** Keep asking every minute, so a server down at start recovers without a restart. */
  start() {
    setInterval(() => {
      void this.discover();
    }, DISCOVERY_RETRY_MS).unref();
  }

  private async discoverFrom(source: Source): Promise<void> {
    try {
      const { tools: offered, instructions } = await source.connection.listTools();
      source.reads = readTools(offered);
      if (source.failed) console.log(`MCP server (${source.connection.label}) answers tools/list again; its tools are available.`);
      source.failed = false;
      const announced = `${instructions ?? ""}\n${source.reads.map((tool) => tool.name).join(", ")}`;
      if (source.announced !== announced) {
        if (instructions) console.log(`MCP server (${source.connection.label}) instructions: ${instructions}`);
        console.log(`MCP server (${source.connection.label}) offers ${source.reads.length} read tool(s): ${source.reads.map((tool) => tool.name).join(", ") || "none"}`);
        source.announced = announced;
      }
    } catch (error) {
      if (!source.failed) {
        console.error(
          `Memory tools unavailable: the MCP server for ${source.connection.label} did not answer tools/list: ${error instanceof Error ? error.message : String(error)}. Finrod continues without them.`,
        );
      }
      source.failed = true;
    }
  }
}
