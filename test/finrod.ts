import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { DatabaseSync } from "node:sqlite";
import { createServer as createHttpServer, type Server as HttpServer } from "node:http";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after } from "node:test";
import photon from "@silvia-odwyer/photon-node";

export type Message = { id: number; role: "user" | "assistant"; text: string; error?: string; file?: string };
export type Live = { busy: boolean; partial?: string };
export type State = { messages: Message[]; live: Live };

export const GATEWAY_TOKEN = "test-gateway-token-0123456789abcdef";
/** A request as the gateway sends it, with the token. */
export function call(url: string, init: RequestInit = {}) {
  return fetch(url, { ...init, headers: { authorization: `Bearer ${GATEWAY_TOKEN}`, ...(init.headers as Record<string, string>) } });
}

export const IMLADRIS_TOKEN = "test-imladris-token";
export const IMLADRIS_LIBRARY_TOKEN = "test-imladris-library-token";
export type ImladrisItem = { source: string; source_id: string; author: string; at: string; thread?: string; title?: string; text: string };

/** Imladris's tables, as the stand-in rebuilds them for each query. */
const IMLADRIS_SCHEMA = `CREATE TABLE items (id INTEGER PRIMARY KEY, source TEXT NOT NULL, source_id TEXT NOT NULL, author TEXT NOT NULL,
    at TEXT NOT NULL, seen_at TEXT NOT NULL, thread TEXT, labels TEXT NOT NULL DEFAULT '[]', title TEXT, url TEXT, text TEXT NOT NULL);
  CREATE VIRTUAL TABLE items_fts USING fts5(title, text, content = 'items', content_rowid = 'id', tokenize = 'trigram remove_diacritics 1');
  CREATE VIEW latest AS SELECT * FROM items WHERE id IN (SELECT max(id) FROM items GROUP BY source, source_id);`;

/**
 * A stand-in for Imladris: `append` keeps each new item once, as the real store does, and `sql` runs the query on
 * SQLite with Imladris's tables. Finrod's token sees only the rows by the user and Finrod; the library token sees all,
 * and may not write. Every query is kept with the scope it ran in. While `down`, it answers HTTP 503.
 */
export async function stubImladris() {
  const stub = { url: "", items: [] as ImladrisItem[], appends: 0, queries: [] as { scope: "trusted" | "all"; query: string }[], down: false };
  const server = createHttpServer(async (request, response) => {
    let body = "";
    for await (const chunk of request) body += chunk;
    const send = (result: object) => response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", id: 1, result }));
    const refuse = (text: string) => send({ isError: true, content: [{ type: "text", text }] });
    if (stub.down) return response.writeHead(503).end();
    const scope = ({ [`Bearer ${IMLADRIS_TOKEN}`]: "trusted", [`Bearer ${IMLADRIS_LIBRARY_TOKEN}`]: "all" } as const)[request.headers.authorization ?? ""];
    if (!scope) return response.writeHead(401).end();
    const { name, arguments: args } = JSON.parse(body).params as { name: string; arguments: { items: ImladrisItem[]; query: string; params: unknown[] } };
    if (name === "append") {
      if (scope !== "trusted") return refuse("this client may not write");
      stub.appends++;
      const fresh = args.items.filter((item) => !stub.items.some((kept) => kept.source === item.source && kept.source_id === item.source_id && kept.text === item.text));
      stub.items.push(...fresh);
      return send({ content: [], structuredContent: { added: fresh.length, skipped: args.items.length - fresh.length } });
    }
    stub.queries.push({ scope, query: args.query });
    const db = new DatabaseSync(":memory:");
    try {
      db.exec(IMLADRIS_SCHEMA);
      const insert = db.prepare("INSERT INTO items (source, source_id, author, at, seen_at, thread, title, text) VALUES (?, ?, ?, ?, ?, ?, ?, ?)");
      for (const item of stub.items) {
        if (scope === "all" || item.author !== "other") insert.run(item.source, item.source_id, item.author, item.at, item.at, item.thread ?? null, item.title ?? null, item.text);
      }
      db.exec("INSERT INTO items_fts (items_fts) VALUES ('rebuild')");
      const statement = db.prepare(args.query);
      statement.setReturnArrays(true);
      const rows = statement.all(...((args.params ?? []) as string[]));
      return send({ content: [], structuredContent: { columns: statement.columns().map((column) => column.name), rows, cut: null } });
    } catch (error) {
      return refuse(`query failed: ${(error as Error).message}`);
    } finally {
      db.close();
    }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  stub.url = `http://127.0.0.1:${(server.address() as { port: number }).port}/mcp`;
  stubs.push(server);
  return stub;
}

const stubs: HttpServer[] = [];
const dataDirs: string[] = [];
const servers: ChildProcess[] = [];

after(async () => {
  for (const server of servers) server.kill("SIGKILL");
  for (const stub of stubs) stub.close();
  await Promise.all(dataDirs.map((dir) => rm(dir, { recursive: true, force: true })));
});

export async function newDataDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "finrod-test-"));
  dataDirs.push(dir);
  return dir;
}

export async function freePort(): Promise<number> {
  const probe = createServer();
  await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", resolve));
  const { port } = probe.address() as { port: number };
  await new Promise((resolve) => probe.close(resolve));
  return port;
}

/** Start the built server on `dataDir` with the OpenRouter stub preloaded; with `imladris`, Finrod's memory is that stand-in. */
export async function startServer(dataDir: string, options: { hang: boolean; model?: string; port?: number; canaryFile?: string; contextTokens?: number; imladris?: string }) {
  const port = options.port ?? (await freePort());
  const child = spawn(process.execPath, ["--import", "./test/stub-openrouter.mjs", "dist/server/main.js"], {
    env: {
      ...process.env,
      FINROD_PROVIDER: "openrouter",
      OPENROUTER_API_KEY: "test-key",
      FINROD_STUB_HANG: options.hang ? "1" : "0",
      FINROD_PORT: String(port),
      FINROD_DATA_DIR: dataDir,
      ...(options.model ? { FINROD_MODEL: options.model } : {}),
      ...(options.canaryFile ? { FINROD_CANARY_FILE: options.canaryFile } : {}),
      ...(options.contextTokens ? { FINROD_CONTEXT_TOKENS: String(options.contextTokens) } : {}),
      ...(options.imladris ? { FINROD_IMLADRIS_URL: options.imladris, FINROD_IMLADRIS_TOKEN: IMLADRIS_TOKEN, FINROD_IMLADRIS_LIBRARY_TOKEN: IMLADRIS_LIBRARY_TOKEN } : {}),
      FINROD_GATEWAY_TOKEN: GATEWAY_TOKEN,
      FINROD_TRANSCRIBE_COMMAND: "test/stub-transcribe.mjs",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  servers.push(child);
  // Everything the process writes, as the system log would keep it.
  let output = "";
  child.stderr!.on("data", (data: Buffer) => {
    output += data.toString();
    process.stderr.write(data);
  });
  await new Promise<void>((resolve, reject) => {
    child.once("exit", (code) => reject(new Error(`Server exited with code ${code} before listening.`)));
    child.stdout!.on("data", (data: Buffer) => {
      output += data.toString();
      if (data.toString().includes("Finrod listening")) resolve();
    });
  });
  return { base: `http://127.0.0.1:${port}`, output: () => output, kill: () => new Promise((resolve) => (child.exitCode !== null || child.signalCode !== null ? resolve(undefined) : (child.once("exit", resolve), child.kill("SIGKILL")))) };
}

/** A one-page PDF whose page shows `text`, or no text at all, like a scan. */
export function pdf(text: string): Buffer {
  const content = text ? `BT /F1 12 Tf 10 50 Td (${text}) Tj ET` : "";
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 100] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>",
    `<< /Length ${content.length} >>\nstream\n${content}\nendstream`,
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
  ];
  let out = "%PDF-1.4\n";
  const offsets = objects.map((body, index) => {
    const offset = out.length;
    out += `${index + 1} 0 obj\n${body}\nendobj\n`;
    return offset;
  });
  const xref = out.length;
  out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.map((offset) => `${String(offset).padStart(10, "0")} 00000 n \n`).join("")}`;
  out += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(out, "latin1");
}

/** A grey PNG of `width` by `height` pixels. */
export function png(width: number, height: number): Buffer {
  const image = new photon.PhotonImage(new Uint8Array(width * height * 4).fill(200), width, height);
  try {
    return Buffer.from(image.get_bytes());
  } finally {
    image.free();
  }
}

export async function post(base: string, path: string, body?: unknown) {
  const response = await call(base + path, { method: "POST", ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  assert.equal(response.ok, true, `POST ${path} returned ${response.status}`);
  return (await response.json()) as Record<string, unknown>;
}

/** Wait until `done` holds, checking every 100 ms for up to 15 seconds. */
export async function until(what: string, done: () => boolean) {
  for (const end = Date.now() + 15_000; !done(); await new Promise((resolve) => setTimeout(resolve, 100))) {
    if (Date.now() > end) throw new Error(`Timed out waiting for ${what}.`);
  }
}

/** Follow a conversation's event stream until `done` accepts a state; return every state seen. */
export async function follow(base: string, id: number, done: (state: State) => boolean, ms = 15_000): Promise<State[]> {
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(new Error("Timed out waiting for the conversation to reach the expected state.")), ms);
  const seen: State[] = [];
  const state: State = { messages: [], live: { busy: false } };
  try {
    const response = await call(`${base}/api/conversations/${id}/events`, { signal: abort.signal });
    const decoder = new TextDecoder();
    let buffered = "";
    for await (const chunk of response.body!) {
      buffered += decoder.decode(chunk as Uint8Array, { stream: true });
      for (let end = buffered.indexOf("\n\n"); end >= 0; end = buffered.indexOf("\n\n")) {
        const event = /^event: (\w+)\ndata: (.*)$/m.exec(buffered.slice(0, end));
        buffered = buffered.slice(end + 2);
        if (!event) continue;
        if (event[1] === "messages") state.messages = JSON.parse(event[2]!);
        if (event[1] === "live") state.live = JSON.parse(event[2]!);
        seen.push(structuredClone(state));
        if (done(state)) return seen;
      }
    }
    throw new Error("The event stream ended before the conversation reached the expected state.");
  } finally {
    clearTimeout(timer);
    abort.abort();
  }
}
