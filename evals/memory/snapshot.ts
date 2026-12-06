import { cp, mkdir, readdir, readFile, rename, rm, stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { EntryRecord } from "@earendil-works/pi-durable";
import { Transcript } from "../../server/chat.js";
import { sha256, snapshotDir, writeAtomic } from "./data.js";

/**
 * Freeze what the eval reads: the user's stream as messages, the wiki's pages, and the hash of the ChatGPT import, which
 * never changes. The snapshot's ID is the hash of its content, so the same data gives the same ID and a second run
 * writes nothing. Finrod's database is only read.
 */
export async function snapshot(profile: string): Promise<string> {
  const db = new DatabaseSync(join(profile, "finrod.sqlite"), { readOnly: true });
  let messages: string;
  try {
    // Finrod's index of conversations; the newest, first in it, is the user's stream. Wiki updates are not in it.
    const revisions = db.prepare(`SELECT r.kind, r.content FROM documents d JOIN document_revisions r ON r.document_id = d.id WHERE d.kind = '"finrod.conversations"' ORDER BY r.seq`).all() as { kind: string; content: string }[];
    if (revisions.length !== 1 || revisions[0]!.kind !== "base") {
      throw new Error(`The conversation index has ${revisions.length} revisions; this reader handles only one base. Read it through pi-durable instead.`);
    }
    const stream = (JSON.parse(revisions[0]!.content) as { items: { id: number }[] }).items[0]?.id;
    if (stream === undefined) throw new Error("Finrod has no conversation yet.");
    const transcript = new Transcript();
    // One read transaction, so the entries are one consistent state while Finrod keeps writing.
    db.exec("BEGIN");
    for (const { record } of db.prepare("SELECT record FROM entries WHERE conversation_id = ? ORDER BY id").iterate(stream) as Iterable<{ record: string }>) {
      transcript.add(JSON.parse(record) as EntryRecord);
    }
    db.exec("COMMIT");
    messages = transcript.messages.filter((message) => message.text).map((message) => JSON.stringify({ id: message.id, role: message.role, at: message.at, text: message.text })).join("\n");
  } finally {
    db.close();
  }

  const wikiDir = join(profile, "wiki");
  const pages = (await readdir(wikiDir, { recursive: true })).filter((path) => path.endsWith(".md") && !path.startsWith(".git")).sort();
  const pageHashes = Object.fromEntries(await Promise.all(pages.map(async (path) => [path, sha256(await readFile(join(wikiDir, path)))] as const)));
  const chatgptPath = join(profile, "chatgpt", "chatgpt.sqlite");
  const chatgpt = await stat(chatgptPath).then(async () => sha256(await readFile(chatgptPath)), () => null);
  const content = { stream: sha256(messages), pages: pageHashes, chatgpt };
  const id = sha256(JSON.stringify(content)).slice(0, 12);

  const dir = snapshotDir(profile, id);
  if (await stat(join(dir, "manifest.json")).then(() => true, () => false)) return id;
  const work = `${dir}.partial`;
  await rm(work, { recursive: true, force: true });
  await mkdir(join(work, "wiki"), { recursive: true, mode: 0o700 });
  await writeAtomic(join(work, "stream.jsonl"), `${messages}\n`);
  for (const path of pages) {
    await mkdir(join(work, "wiki", dirname(path)), { recursive: true, mode: 0o700 });
    await cp(join(wikiDir, path), join(work, "wiki", path));
  }
  await writeAtomic(join(work, "manifest.json"), JSON.stringify({ id, takenAt: new Date().toISOString(), messages: messages.split("\n").length, ...content }, null, 2));
  await rename(work, dir);
  return id;
}
