import { existsSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";

/** A message the user or ChatGPT wrote before Finrod. */
export type ImportedMessage = { id: number; role: "user" | "assistant"; at: number; text: string; title: string };

const SELECT = "SELECT m.id, m.role, m.at, m.text, c.title, m.conversation FROM messages m JOIN conversations c ON c.id = m.conversation";

/**
 * The user's ChatGPT history in `<profile>/chatgpt/chatgpt.sqlite`, which a one-off import wrote. Finrod only reads it,
 * to copy it to Imladris; without the file, there is nothing to copy.
 */
export class ChatGPT {
  private constructor(private readonly db: DatabaseSync) {}

  /** The import, or `undefined` when there is none. */
  static open(path: string): ChatGPT | undefined {
    if (!existsSync(path)) return undefined;
    try {
      const db = new DatabaseSync(path, { readOnly: true });
      db.prepare(`${SELECT} LIMIT 1`).all();
      return new ChatGPT(db);
    } catch (error) {
      throw new Error(`The ChatGPT import ${path} does not open as one; import it again, or delete its folder to go without it.`, { cause: error });
    }
  }

  /** Up to `count` messages after message `after`, oldest first, with the ChatGPT conversation each belongs to. */
  after(after: number, count: number): (ImportedMessage & { conversation: string })[] {
    return this.db.prepare(`${SELECT} WHERE m.id > ? ORDER BY m.id LIMIT ?`).all(after, count) as (ImportedMessage & { conversation: string })[];
  }
}

