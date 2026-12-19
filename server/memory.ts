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

/**
 * The model's memory of past conversations: whatever read tools the MCP server behind each
 * configured token offers, exposed verbatim under a prefix. The `memory_` prefix reads with
 * Finrod's own token, which sees only trusted rows; `library_` reads with the second token,
 * which sees everything including text by strangers. Finrod knows neither the server's tools
 * nor its storage until the server answers `tools/list`; if a server is down at start, the
 * cause is logged and Finrod runs without its tools.
 */
export async function remembering(memory: McpConnection, library: McpConnection | undefined) {
  const tools = [];
  for (const [prefix, connection] of [["memory", memory], ...(library ? [["library", library] as const] : [])] as const) {
    try {
      const { tools: offered, instructions } = await connection.listTools();
      const reads = readTools(offered);
      if (instructions) console.log(`MCP server (${connection.label}) instructions: ${instructions}`);
      console.log(`MCP server (${connection.label}) offers ${reads.length} read tool(s): ${reads.map((tool) => tool.name).join(", ") || "none"}`);
      tools.push(...reads.map((tool) => passthrough(prefix, connection, tool)));
    } catch (error) {
      console.error(
        `Memory tools unavailable: the MCP server for ${connection.label} did not answer tools/list: ${error instanceof Error ? error.message : String(error)}. Finrod continues without them.`,
      );
    }
  }
  const search = tools.find((tool) => tool.name.toLowerCase().includes("search"));
  return { extension: defineExtension({ name: "memory", tools }), searchTool: search?.name, available: tools.length > 0 };
}
