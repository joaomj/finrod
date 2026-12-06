import { createHash } from "node:crypto";
import { readFile, writeFile, rename } from "node:fs/promises";
import { join } from "node:path";
import type { ChatMessage } from "../../server/chat.js";

/** Everything the memory eval keeps lives here, inside the encrypted data folder, never in Git. */
export const evalDir = (profile: string) => join(profile, "evals", "memory");
export const snapshotDir = (profile: string, id: string) => join(evalDir(profile), "snapshots", id);

/** A source a fact cites, as search prints it: `#123` for the stream, `#c123` for the ChatGPT import. */
export type Ref = `#${number}` | `#c${number}`;

/** One probe of the golden set: a message that needs a fact the user once wrote, and the messages that say it. */
export type Probe = {
  id: string;
  /** `explicit` names the past ("what was that dentist?"); `implicit` only needs it ("book me a dinner place"). */
  kind: "explicit" | "implicit";
  probe: string;
  gold: Ref[];
  /** Kept with the probe, so the set outlives the wiki it was drawn from. */
  fact: string;
  page: string;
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

/** The refs in a search result, in the order search ranked them; pages are left out. */
export function refsOf(result: string): Ref[] {
  return [...result.matchAll(/^\[#(c?\d+) /gm)].map(([, id]) => `#${id}` as Ref);
}
