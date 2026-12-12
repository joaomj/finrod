import { createHash } from "node:crypto";
import { readFile, writeFile, rename } from "node:fs/promises";
import { join } from "node:path";
import type { ChatMessage } from "../../server/chat.js";

/** Everything the memory eval keeps lives here, inside the encrypted data folder, never in Git. */
export const evalDir = (profile: string) => join(profile, "evals", "memory");
export const snapshotDir = (profile: string, id: string) => join(evalDir(profile), "snapshots", id);

/**
 * A message a fact cites: `#123` for the stream, `#c123` for the ChatGPT import. A result row that is no such message
 * keeps another tag, such as `i45` for Imladris row 45, so it still counts against precision.
 */
export type Ref = string;

/** One probe of the golden set: a message that needs a fact the user once wrote, and the messages that say it. */
export type Probe = {
  id: string;
  /** `explicit` names the past ("what was that dentist?"); `implicit` only needs it ("book me a dinner place"). */
  kind: "explicit" | "implicit";
  probe: string;
  gold: Ref[];
  /** Kept with the probe, so the set outlives the wiki it was drawn from. */
  fact: string;
  sources: { ref: Ref; text: string }[];
};

export const sha256 = (data: string | Buffer) => createHash("sha256").update(data).digest("hex");

export async function readJsonl<T>(path: string): Promise<T[]> {
  const text = await readFile(path, "utf8").catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return "";
    throw new Error(`Reading ${path} failed.`, { cause: error });
  });
  return text.split("\n").filter(Boolean).map((line, n) => {
    try {
      return JSON.parse(line) as T;
    } catch (error) {
      throw new Error(`${path} line ${n + 1} is not JSON.`, { cause: error });
    }
  });
}

/** Write `text` whole or not at all. */
export async function writeAtomic(path: string, text: string, mode = 0o600) {
  await writeFile(`${path}.tmp`, text, { mode });
  await rename(`${path}.tmp`, path);
}

export async function loadStream(profile: string, snapshot: string): Promise<ChatMessage[]> {
  const path = join(snapshotDir(profile, snapshot), "stream.jsonl");
  const messages = await readJsonl<ChatMessage>(path);
  if (!messages.length) throw new Error(`Snapshot ${snapshot} has no messages at ${path}; take one with: memory-eval snapshot`);
  return messages;
}

/**
 * The refs of the rows in a `memory` or `library` result, in the order the query returned them. The result is the table
 * the model reads: a JSON array of column names, then one JSON array per row. A row names its message by `source` and
 * `source_id`, by `source_id` alone, or by Imladris's `id`, which `ids` maps to the gold refs; failing all three, a text
 * column that is a passage of a gold message names it, as `snippet()` returns one. A row named no other way is `null`.
 */
export function refsOf(result: string, gold: Pick<Probe, "gold" | "sources">, ids: ReadonlyMap<number, Ref>): (Ref | null)[] {
  const [head, ...lines] = result.split("\n").filter((line) => line.startsWith("["));
  if (!head) return [];
  const columns = JSON.parse(head) as string[];
  const at = (name: string) => columns.indexOf(name);
  const [id, source, sourceId] = [at("id"), at("source"), at("source_id")];
  return lines.map((line) => {
    const row = JSON.parse(line) as unknown[];
    if (sourceId >= 0 && row[sourceId] != null) {
      const number = String(row[sourceId]);
      if (source >= 0) return row[source] === "finrod" ? `#${number}` : row[source] === "chatgpt" ? `#c${number}` : `${String(row[source])}:${number}`;
      return gold.gold.find((ref) => ref.replace(/^#c?/, "") === number) ?? `?${number}`;
    }
    if (id >= 0 && typeof row[id] === "number") return ids.get(row[id]) ?? `i${row[id]}`;
    const passages = row.flatMap((cell) => (typeof cell === "string" ? [cell.replace(/^…|…$/g, "").trim()] : [])).filter((text) => text.length >= MIN_PASSAGE);
    return gold.sources.find((source) => passages.some((text) => source.text.includes(text)))?.ref ?? null;
  });
}
/** Shorter text could be in any message. */
const MIN_PASSAGE = 20;
