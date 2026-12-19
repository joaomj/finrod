import { McpClient, StreamableHttpTransport, type Tool } from "@earendil-works/pi-mcp";

/** Timeout for one MCP request to Imladris, on the tailnet. */
const REQUEST_TIMEOUT_MS = 30_000;

/**
 * A connection to one MCP server Finrod is configured with, reached only through the MCP
 * protocol: Finrod discovers what the server offers with `tools/list` and calls tools by the
 * names and schemas the server advertises. Nothing in Finrod knows how the server stores its
 * data, what its schema is, or even which tools it has until it answers. Each operation opens
 * a fresh connection, so a server restart or another instance cannot leave a stale session.
 */
export class McpConnection {
  constructor(
    /** What this connection is for, in log lines: which configured token it uses. */
    readonly label: string,
    private readonly url: string,
    private readonly token: string,
  ) {}

  /** Every tool the server offers, with the schemas it advertises. */
  async listTools(): Promise<{ tools: Tool[]; instructions?: string | undefined }> {
    return this.withClient(async (client) => ({ tools: await client.listTools(), instructions: client.instructions }));
  }

  /** Call one tool the server offers, by the name it advertises. */
  async call(name: string, args: Record<string, unknown>, signal?: AbortSignal) {
    return this.withClient((client) => client.callTool(name, args, signal ? { signal } : {}));
  }

  private async withClient<T>(run: (client: McpClient) => Promise<T>): Promise<T> {
    const client = new McpClient({ name: "finrod", version: "0.3.0", requestTimeoutMs: REQUEST_TIMEOUT_MS });
    try {
      await client.connect(
        new StreamableHttpTransport({
          url: this.url,
          headers: { authorization: `Bearer ${this.token}` },
          openGetStream: false,
          reconnect: { maxRetries: 0 },
        }),
      );
      return await run(client);
    } catch (error) {
      throw new Error(`MCP server for ${this.label} failed: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
    } finally {
      await client.close().catch((error: unknown) =>
        console.error(`Closing the MCP connection for ${this.label} failed: ${error instanceof Error ? error.message : String(error)}`),
      );
    }
  }
}

/** The tools that only read, by the annotation the server advertises; everything else stays programmatic. */
export function readTools(tools: Tool[]): Tool[] {
  return tools.filter((tool) => tool.annotations?.readOnlyHint === true);
}

/**
 * The one batch-append tool: not read-only, safe to repeat, and taking an `items` batch.
 * Found by what it advertises, never by name, so the server may rename its tools freely.
 */
export function appendTool(tools: Tool[]): Tool | undefined {
  return tools.find(
    (tool) =>
      tool.annotations?.readOnlyHint === false &&
      tool.annotations?.idempotentHint === true &&
      typeof tool.inputSchema === "object" &&
      tool.inputSchema !== null &&
      "items" in ((tool.inputSchema.properties as Record<string, unknown> | undefined) ?? {}),
  );
}
