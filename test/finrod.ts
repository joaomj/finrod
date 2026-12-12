import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { createServer as createHttpServer, type Server as HttpServer } from "node:http";
import { createServer } from "node:net";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { after } from "node:test";
import photon from "@silvia-odwyer/photon-node";

export type WikiChange = { change: number; pages: { path: string; added: string[]; removed: string[] }[] };
export type Message = { id: number; role: "user" | "assistant"; text: string; error?: string; file?: string };
export type Live = { busy: boolean; partial?: string };
export type State = { messages: Message[]; live: Live };

export const GATEWAY_TOKEN = "test-gateway-token-0123456789abcdef";
/** A request as the gateway sends it, with the token. */
export function call(url: string, init: RequestInit = {}) {
  return fetch(url, { ...init, headers: { authorization: `Bearer ${GATEWAY_TOKEN}`, ...(init.headers as Record<string, string>) } });
}

const IMLADRIS_TOKEN = "test-imladris-token";
export type ImladrisItem = { source: string; source_id: string; author: string; at: string; thread: string; title?: string; text: string };

/**
 * A stand-in for Imladris: `append` keeps each new item once, as the real store does, and `sql` answers only the
 * newest-message queries Finrod asks: of a source, or of Finrod's messages in one thread. While `down`, it answers HTTP 503.
 */
export async function stubImladris() {
  const stub = { url: "", items: [] as ImladrisItem[], appends: 0, queries: 0, down: false };
  const server = createHttpServer(async (request, response) => {
    let body = "";
    for await (const chunk of request) body += chunk;
    const reply = (result: unknown) => response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { content: [], structuredContent: result } }));
    if (stub.down) return response.writeHead(503).end();
    if (request.headers.authorization !== `Bearer ${IMLADRIS_TOKEN}`) return response.writeHead(401).end();
    const { name, arguments: args } = JSON.parse(body).params as { name: string; arguments: { items: ImladrisItem[]; query: string; params: string[] } };
    if (name === "append") {
      stub.appends++;
      const fresh = args.items.filter((item) => !stub.items.some((kept) => kept.source === item.source && kept.source_id === item.source_id && kept.text === item.text));
      stub.items.push(...fresh);
      return reply({ added: fresh.length, skipped: args.items.length - fresh.length });
    }
    stub.queries++;
    const held = args.query.includes("thread = ?") ? stub.items.filter((item) => item.source === "finrod" && item.thread === args.params[0]) : stub.items.filter((item) => item.source === args.params[0]);
    const ids = held.map((item) => Number(item.source_id));
    return reply({ columns: ["max"], rows: [[ids.length ? Math.max(...ids) : null]], cut: null });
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
  await writeFile(join(dir, "memory-key"), "correct horse battery staple\n");
  return dir;
}

export async function freePort(): Promise<number> {
  const probe = createServer();
  await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", resolve));
  const { port } = probe.address() as { port: number };
  await new Promise((resolve) => probe.close(resolve));
  return port;
}

/**
 * Start the built server on `dataDir` with the OpenRouter stub preloaded, or, with `live`, on the real Claude models
 * through the Claude Code login on this machine. The wiki waits an hour unless told otherwise.
 */
export async function startServer(dataDir: string, options: { hang: boolean; live?: boolean; model?: string; wikiModel?: string; wikiIdleSeconds?: number; wikiCleanupSeconds?: number; port?: number; canaryFile?: string; contextTokens?: number; imladris?: string }) {
  const port = options.port ?? (await freePort());
  const provider = options.live
    ? { FINROD_PROVIDER: "claude-directsdk", FINROD_WIKI_PROVIDER: "claude-directsdk", CLAUDE_DIRECTSDK_COMMAND: join(homedir(), ".local", "bin", "claude"), DISABLE_AUTOUPDATER: "1" }
    : { FINROD_PROVIDER: "openrouter", FINROD_WIKI_PROVIDER: "openrouter", OPENROUTER_API_KEY: "test-key", FINROD_STUB_HANG: options.hang ? "1" : "0" };
  const child = spawn(process.execPath, [...(options.live ? [] : ["--import", "./test/stub-openrouter.mjs"]), "dist/server/main.js"], {
    env: {
      ...process.env,
      ...provider,
      FINROD_PORT: String(port),
      FINROD_DATA_DIR: dataDir,
      ...(options.model ? { FINROD_MODEL: options.model } : {}),
      ...(options.wikiModel ? { FINROD_WIKI_MODEL: options.wikiModel } : {}),
      ...(options.canaryFile ? { FINROD_CANARY_FILE: options.canaryFile } : {}),
      ...(options.contextTokens ? { FINROD_CONTEXT_TOKENS: String(options.contextTokens) } : {}),
      ...(options.imladris ? { FINROD_IMLADRIS_URL: options.imladris, FINROD_IMLADRIS_TOKEN: IMLADRIS_TOKEN } : {}),
      FINROD_GATEWAY_TOKEN: GATEWAY_TOKEN,
      FINROD_TRANSCRIBE_COMMAND: "test/stub-transcribe.mjs",
      FINROD_MEMORY_KEY_FILE: join(dataDir, "memory-key"),
      FINROD_WIKI_IDLE_SECONDS: String(options.wikiIdleSeconds ?? 3600),
      FINROD_WIKI_CLEANUP_SECONDS: String(options.wikiCleanupSeconds ?? 7 * 24 * 3600),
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

/** The facts of a page, without their sources. */
const facts = (page?: { content: string }) => new Set((page?.content ?? "").split("\n").flatMap((line) => (line.startsWith("- ") ? [line.slice(2).replace(/ \(source: [^()]+\)$/, "")] : [])));

/** The changes the wiki recorded in `dataDir`'s default profile, oldest first, each page with the facts it gained and lost, once `done` accepts them. */
export async function wikiChanges(dataDir: string, done: (changes: WikiChange[]) => boolean | Promise<boolean>, ms = 15_000): Promise<WikiChange[]> {
  const dir = join(dataDir, "profiles", "default", "wiki-changes");
  for (const end = Date.now() + ms; Date.now() < end; await new Promise((resolve) => setTimeout(resolve, 200))) {
    const files = (await readdir(dir).catch(() => [])).filter((name) => name.endsWith(".json")).sort((a, b) => parseInt(a) - parseInt(b));
    const changes = await Promise.all(files.map(async (name) => {
      const record = JSON.parse(await readFile(join(dir, name), "utf8")) as Record<string, { before?: { content: string }; after?: { content: string } }>;
      const pages = Object.entries(record).flatMap(([path, { before, after }]) => {
        const [was, is] = [facts(before), facts(after)];
        const page = { path, added: [...is].filter((fact) => !was.has(fact)), removed: [...was].filter((fact) => !is.has(fact)) };
        return page.added.length || page.removed.length ? [page] : [];
      });
      return { change: parseInt(name), pages };
    }));
    const changed = changes.filter((change) => change.pages.length);
    if (await done(changed)) return changed;
  }
  throw new Error("Timed out waiting for the wiki to change.");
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
