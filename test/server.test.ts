import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createCipheriv, randomBytes, scryptSync } from "node:crypto";
import { mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import { call, follow, GATEWAY_TOKEN, newDataDir, pdf, png, post, startServer, stubImladris, wikiChanges, type Message, type State, type WikiChange } from "./finrod.ts";

const answered = (state: State) => !state.live.busy && state.messages.some((m) => m.role === "assistant" && !m.error);

test("a message streams its answer and the conversation reopens with the same history", async () => {
  const { base, kill } = await startServer(await newDataDir(), { hang: false });
  try {
    const id = ((await (await call(`${base}/api/stream`)).json()) as { id: number }).id;
    const watching = follow(base, id, answered);
    await post(base, `/api/conversations/${id}/messages`, { text: "hello", requestId: "request-0001" });
    const states = await watching;

    assert.ok(states.some((s) => s.live.busy && s.live.partial === "Stub answer"), "the partial answer was streamed before it finished");
    const final = states.at(-1)!;
    assert.deepEqual(
      final.messages.map(({ role, text }) => ({ role, text })),
      [
        { role: "user", text: "hello" },
        { role: "assistant", text: "Stub answer to: hello" },
      ],
    );

    const reopened = await follow(base, id, (state) => state.messages.length > 0);
    assert.deepEqual(reopened.at(-1)!.messages, final.messages);
    assert.equal(((await (await call(`${base}/api/stream`)).json()) as { id: number }).id, id, "the stream stays the same conversation");
  } finally {
    await kill();
  }
});

test("an answer reaches the user without em or en dashes, except in code", async () => {
  const { base, kill } = await startServer(await newDataDir(), { hang: false });
  try {
    const id = ((await (await call(`${base}/api/stream`)).json()) as { id: number }).id;
    await post(base, `/api/conversations/${id}/messages`, { text: "Ele — o João — veio entre 10–20h, `a—b`", requestId: "request-0050" });
    const answer = (await follow(base, id, answered)).at(-1)!.messages.at(-1)!;
    assert.equal(answer.text, "Stub answer to: Ele, o João, veio entre 10-20h, `a—b`");
  } finally {
    await kill();
  }
});

test("a server killed mid-answer restarts without losing or duplicating the conversation", async () => {
  const dir = await newDataDir();
  const first = await startServer(dir, { hang: true });
  const id = ((await (await call(`${first.base}/api/stream`)).json()) as { id: number }).id;
  await post(first.base, `/api/conversations/${id}/messages`, { text: "hello", requestId: "request-0002" });
  await follow(first.base, id, (state) => state.live.partial === "Stub answer");
  await first.kill();

  const second = await startServer(dir, { hang: false });
  try {
    const states = await follow(second.base, id, answered);
    const messages = states.at(-1)!.messages;
    assert.deepEqual(
      messages.map(({ role, text, error }) => ({ role, text, error })),
      [
        { role: "user", text: "hello", error: undefined },
        { role: "assistant", text: "Stub answer", error: "Interrupted." },
        { role: "assistant", text: "Stub answer to: hello", error: undefined },
      ],
    );

    // The phone retries the send it never saw confirmed; the repeat must change nothing.
    await post(second.base, `/api/conversations/${id}/messages`, { text: "hello", requestId: "request-0002" });
    await new Promise((resolve) => setTimeout(resolve, 1_500));
    const settled = await follow(second.base, id, (state) => !state.live.busy);
    assert.deepEqual(settled.at(-1)!.messages, messages);
  } finally {
    await second.kill();
  }
});

test("after a model change, an existing conversation answers with the new model", async () => {
  const dir = await newDataDir();
  const first = await startServer(dir, { hang: false });
  const id = ((await (await call(`${first.base}/api/stream`)).json()) as { id: number }).id;
  await post(first.base, `/api/conversations/${id}/messages`, { text: "which model?", requestId: "request-0003" });
  await follow(first.base, id, answered);
  await first.kill();

  const second = await startServer(dir, { hang: false, model: "openai/gpt-4o-mini" });
  try {
    await post(second.base, `/api/conversations/${id}/messages`, { text: "which model?", requestId: "request-0004" });
    const states = await follow(second.base, id, (state) => !state.live.busy && state.messages.length === 4);
    assert.deepEqual(
      states.at(-1)!.messages.filter((m) => m.role === "assistant").map(({ text, error }) => ({ text, error })),
      [
        { text: "Model deepseek/deepseek-v4.1-flash-1017", error: undefined },
        { text: "Model openai/gpt-4o-mini", error: undefined },
      ],
    );
  } finally {
    await second.kill();
  }
});

test("every answer waits for the gateway until it is acknowledged, across restarts, and only the gateway gets in", async () => {
  const dir = await newDataDir();
  const first = await startServer(dir, { hang: false });
  const answers = async (base: string) => {
    const response = await call(`${base}/api/gateway/answers`);
    assert.equal(response.status, 200);
    return (await response.json()) as { conversation: number; answers: Message[] };
  };
  for (const path of ["/api/stream", "/api/gateway/answers", "/api/conversations/1/messages"]) {
    assert.equal((await fetch(first.base + path)).status, 401, `${path} without the gateway token is refused`);
  }
  const id = ((await (await call(`${first.base}/api/stream`)).json()) as { id: number }).id;
  await post(first.base, `/api/conversations/${id}/messages`, { text: "hello", requestId: "request-0005" });
  await follow(first.base, id, answered);

  const pending = await answers(first.base);
  assert.equal(pending.conversation, id);
  assert.deepEqual(pending.answers.map(({ text }) => text), ["Stub answer to: hello"]);
  await first.kill();

  const second = await startServer(dir, { hang: false });
  try {
    assert.deepEqual((await answers(second.base)).answers, pending.answers, "an unacknowledged answer survives a restart");
    const ack = await call(`${second.base}/api/gateway/answers/ack`, { method: "POST", body: JSON.stringify({ id: pending.answers[0]!.id }) });
    assert.equal(ack.status, 200);
    assert.deepEqual((await answers(second.base)).answers, []);
  } finally {
    await second.kill();
  }
});

test("a failed backup reaches the gateway as one answer, even when the alert runs twice", async () => {
  const server = await startServer(await newDataDir(), { hang: false });
  try {
    const env = { ...process.env, FINROD_GATEWAY_TOKEN: GATEWAY_TOKEN, FINROD_PORT: new URL(server.base).port, MONITOR_INVOCATION_ID: "0123456789abcdef0123456789abcdef" };
    for (let run = 0; run < 2; run++) await promisify(execFile)("deploy/backup-failed", { env });
    const { answers } = (await (await call(`${server.base}/api/gateway/answers`)).json()) as { answers: Message[] };
    assert.equal(answers.length, 1);
    assert.match(answers[0]!.text, /^O backup diário dos seus dados falhou em \d\d\/\d\d\/\d{4}/);
  } finally {
    await server.kill();
  }
});

test("once the chat is quiet, the wiki model keeps what the user said with its source, the chat uses it, undo takes it back, and Git keeps each step", async () => {
  const dir = await newDataDir();
  const wiki = join(dir, "profiles", "default", "wiki");
  const history = async () => (await promisify(execFile)("git", ["-C", wiki, "log", "--format=%s"])).stdout.trim().split("\n");
  let server = await startServer(dir, { hang: false, wikiIdleSeconds: 1, wikiModel: "openai/gpt-4o-mini" });
  try {
    const id = ((await (await call(`${server.base}/api/stream`)).json()) as { id: number }).id;
    let n = 100;
    const ask = async (text: string) => {
      const before = (await follow(server.base, id, () => true)).at(-1)!.messages.length;
      await post(server.base, `/api/conversations/${id}/messages`, { text, requestId: `request-0${++n}` });
      const after = await follow(server.base, id, (state) => !state.live.busy && state.messages.length >= before + 2);
      return after.at(-1)!.messages.slice(before);
    };
    const [said] = await ask("remember: likes green tea");
    await ask("note people/ana.md: Ana is my sister");
    await ask("unsourced topics/secret.md: a fact with no source");

    const pages = (changes: WikiChange[]) => changes.flatMap((change) => change.pages);
    const changes = await wikiChanges(dir, (found) => pages(found).length >= 2);
    assert.deepEqual(pages(changes).sort((a, b) => a.path.localeCompare(b.path)), [
      { path: "core.md", added: ["likes green tea"], removed: [] },
      { path: "people/ana.md", added: ["Ana is my sister"], removed: [] },
    ]);
    assert.equal(await readFile(join(wiki, "core.md"), "utf8"), `- likes green tea (source: #${said!.id})\n`, "each fact names the message it came from");
    assert.match(await readFile(join(wiki, "index.md"), "utf8"), /^- \[people\/ana\.md\]\(people\/ana\.md\): About people\/ana\.md, by openai\/gpt-4o-mini$/m, "FINROD_WIKI_MODEL writes the wiki");
    await assert.rejects(readFile(join(wiki, "topics", "secret.md")), "a fact without its source is refused");

    assert.match((await ask("hello")).at(-1)!.text, /\(knows: likes green tea\)$/, "the core page reaches every answer");
    assert.match((await ask("read: people/ana.md")).at(-1)!.text, /^Read: - Ana is my sister \(source: #\d+\)/, "the chat opens a page from the index");

    assert.match((await ask("search: sister")).at(-1)!.text, /\[page people\/ana\.md\] - Ana is my sister/, "search finds the wiki's pages");

    const undo = (change: number) => call(`${server.base}/api/wiki/changes/${change}/undo`, { method: "POST" });
    let restored = 0;
    for (const { change } of changes) restored += ((await (await undo(change)).json()) as { restored: number }).restored;
    assert.equal(restored, 2);
    assert.doesNotMatch((await ask("hello again")).at(-1)!.text, /knows/, "an undone fact leaves the prompt");
    assert.deepEqual((await readdir(wiki)).filter((name) => name !== ".git"), ["index.md"], "and its pages are gone");
    assert.deepEqual(await (await undo(changes[0]!.change)).json(), { restored: 0 }, "a second undo changes nothing");
    assert.equal((await undo(99_999)).status, 404);
    const updates = changes.map(({ change }) => change);
    assert.deepEqual(
      (await history()).map((subject) => subject.replace(/:.*/, "")),
      [...updates.map((change) => `Undo update ${change}`).reverse(), ...updates.map((change) => `Update ${change}`).reverse()],
      "each update and each undo is one commit",
    );

    await server.kill();
    await writeFile(join(wiki, "core.md"), "- likes black tea (source: #1)\n");
    server = await startServer(dir, { hang: false });
    assert.equal((await history())[0], "Changes made outside Finrod", "an edit made while Finrod was stopped is committed at start");
  } finally {
    await server.kill();
  }
});

test("the index stops at 60 pages: an update can change a listed page but must merge before it adds one", async () => {
  const dir = await newDataDir();
  const wiki = join(dir, "profiles", "default", "wiki");
  await mkdir(wiki, { recursive: true });
  const listed = Array.from({ length: 60 }, (_, n) => `topics/t${n}.md`);
  await writeFile(join(wiki, "index.md"), `# Index\n\n${listed.map((path) => `- [${path}](${path}): old`).join("\n")}\n`);
  const server = await startServer(dir, { hang: false, wikiIdleSeconds: 1 });
  try {
    const id = ((await (await call(`${server.base}/api/stream`)).json()) as { id: number }).id;
    await post(server.base, `/api/conversations/${id}/messages`, { text: "note topics/new.md: one too many", requestId: "request-0301" });
    await follow(server.base, id, (state) => !state.live.busy && state.messages.length >= 2);
    await post(server.base, `/api/conversations/${id}/messages`, { text: "note topics/t0.md: still fits", requestId: "request-0302" });
    // The refused page was asked for first, so by the time t0 changes, it has been tried.
    const changes = await wikiChanges(dir, (found) => found.length > 0);
    assert.deepEqual(changes.flatMap((change) => change.pages), [{ path: "topics/t0.md", added: ["still fits"], removed: [] }]);
    await assert.rejects(readFile(join(wiki, "topics", "new.md")), "the 61st page is refused");
  } finally {
    await server.kill();
  }
});

test("a cleanup runs on its own once due, with no new messages, prunes what is no longer true, and recaps only the facts learned since the last recap", async () => {
  const dir = await newDataDir();
  const server = await startServer(dir, { hang: false, wikiIdleSeconds: 1, wikiCleanupSeconds: 3 });
  try {
    const id = ((await (await call(`${server.base}/api/stream`)).json()) as { id: number }).id;
    await post(server.base, `/api/conversations/${id}/messages`, { text: "remember: likes tea", requestId: "request-0401" });
    await follow(server.base, id, (state) => !state.live.busy && state.messages.length >= 2);
    await post(server.base, `/api/conversations/${id}/messages`, { text: "remember: stale: works at the bakery", requestId: "request-0402" });
    const changes = await wikiChanges(dir, (found) => found.some((change) => change.pages.some((page) => page.removed.length)));
    assert.deepEqual(changes.at(-1)!.pages, [{ path: "core.md", added: [], removed: ["stale: works at the bakery"] }]);
    assert.deepEqual(
      changes.flatMap((change) => change.pages.flatMap((page) => page.added)),
      ["likes tea", "stale: works at the bakery"],
      "the updates before it took in the messages",
    );
    const recaps = async (count: number) => (await follow(server.base, id, (state) => state.messages.filter((m) => m.text.startsWith("This week's recap")).length >= count)).at(-1)!.messages.filter((m) => m.text.startsWith("This week's recap")).map((m) => m.text);
    const [first] = await recaps(1);
    assert.match(first!, /\*\*A\. core\.md\*\*\n- A1\. likes tea\n\nTo correct one/, "the recap numbers each fact the cleanup kept");
    assert.doesNotMatch(first!, /bakery/, "and leaves out what it removed");

    // The update after the cleanup reads the recap; the correction comes in a later one.
    const recapId = (await follow(server.base, id, () => true)).at(-1)!.messages.find((m) => m.text === first)!.id;
    const dream = join(dir, "profiles", "default", "dream.json");
    for (let start = Date.now(); (JSON.parse(await readFile(dream, "utf8")) as { after: number }).after < recapId; ) {
      assert.ok(Date.now() - start < 15_000, "an update reads the recap");
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    await post(server.base, `/api/conversations/${id}/messages`, { text: "remova A1", requestId: "request-0403" });
    await follow(server.base, id, (state) => !state.live.busy && state.messages.at(-1)!.role === "assistant" && state.messages.at(-2)!.text === "remova A1");
    await post(server.base, `/api/conversations/${id}/messages`, { text: "remember: likes coffee", requestId: "request-0404" });
    const [, second] = await recaps(2);
    assert.match(second!, /\*\*A\. core\.md\*\*\n- A1\. likes coffee\n\nTo correct one/, "the next recap holds only what is new since the last");
    assert.doesNotMatch(await readFile(join(dir, "profiles", "default", "wiki", "core.md"), "utf8"), /likes tea/, "a later update removes the fact the recap numbered A1");
  } finally {
    await server.kill();
  }
});

test("search finds past messages by their words, accents and endings aside, and shows what was said around them", async () => {
  const server = await startServer(await newDataDir(), { hang: false });
  try {
    const id = ((await (await call(`${server.base}/api/stream`)).json()) as { id: number }).id;
    let n = 200;
    const ask = async (text: string) => {
      const before = (await follow(server.base, id, () => true)).at(-1)!.messages.length;
      await post(server.base, `/api/conversations/${id}/messages`, { text, requestId: `request-0${++n}` });
      const after = await follow(server.base, id, (state) => !state.live.busy && state.messages.length >= before + 2);
      return after.at(-1)!.messages.slice(before);
    };
    const [doctor] = await ask("Marquei consulta no médico para terça");
    await ask("A Ana tem dois filhos");

    const byAccent = (await ask("search: medico")).at(-1)!.text;
    assert.match(byAccent, new RegExp(`\\[#${doctor!.id} [0-9-]+ [0-9:]+ user\\] Marquei consulta no médico para terça`));
    assert.doesNotMatch(byAccent, /Ana/, "only matching messages come back");
    assert.match((await ask("search: filho*")).at(-1)!.text, /user\] A Ana tem dois filhos/, "a prefix finds other endings");
    assert.match((await ask("search: dentista")).at(-1)!.text, /Nothing matches/);

    const around = (await ask(`around: ${doctor!.id}`)).at(-1)!.text;
    assert.match(around, /user\] Marquei consulta no médico para terça\n\[#\d+ [0-9-]+ [0-9:]+ Finrod\] Stub answer to: Marquei consulta/, "the answer to a found message comes with it");
  } finally {
    await server.kill();
  }
});

/** A memory file as v0.6.0 to v0.9.x wrote it. */
async function sealMemories(file: string, passphrase: string, items: { id: string; text: string; status: string }[]) {
  const salt = randomBytes(16);
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", scryptSync(passphrase, salt, 32), iv);
  const data = Buffer.concat([cipher.update(JSON.stringify(items.map((item) => ({ ...item, createdAt: 0 })))), cipher.final()]);
  const b64 = (bytes: Buffer) => bytes.toString("base64");
  await writeFile(file, JSON.stringify({ salt: b64(salt), iv: b64(iv), tag: b64(cipher.getAuthTag()), data: b64(data) }));
}

test("the memories approved before the wiki move into it once, and only their passphrase opens them", async () => {
  const dir = await newDataDir();
  const profile = join(dir, "profiles", "default");
  await mkdir(profile, { recursive: true });
  await sealMemories(join(profile, "memories.enc"), "correct horse battery staple", [
    { id: "m-0000000a", text: "likes coffee", status: "saved" },
    { id: "m-0000000b", text: "was only proposed", status: "pending" },
  ]);
  const sealed = await readFile(join(profile, "memories.enc"), "utf8");
  await writeFile(join(dir, "memory-key"), "a different passphrase");
  await assert.rejects(startServer(dir, { hang: false }), /exited/, "a wrong passphrase stops Finrod");
  assert.equal(await readFile(join(profile, "memories.enc"), "utf8"), sealed, "and leaves the memories as they were");

  await writeFile(join(dir, "memory-key"), "correct horse battery staple");
  const server = await startServer(dir, { hang: false });
  try {
    const [change] = await wikiChanges(dir, (found) => found.length > 0);
    assert.deepEqual(change!.pages, [{ path: "core.md", added: ["likes coffee"], removed: [] }]);
    assert.equal(await readFile(join(profile, "wiki", "core.md"), "utf8"), "- likes coffee (source: memory m-0000000a)\n");
    await wikiChanges(dir, async () => (await readdir(profile)).includes("memories.enc.imported"));
  } finally {
    await server.kill();
  }
  assert.deepEqual((await readdir(profile)).filter((name) => name.startsWith("memories")), ["memories.enc.imported"]);
});

/** A ChatGPT import as the one-off import script writes it. */
function writeChatGPT(file: string, messages: { role: "user" | "assistant"; text: string }[]) {
  const db = new DatabaseSync(file);
  db.exec(`CREATE TABLE conversations (id TEXT PRIMARY KEY, title TEXT NOT NULL, created INTEGER NOT NULL);
    CREATE TABLE messages (id INTEGER PRIMARY KEY, conversation TEXT NOT NULL, role TEXT NOT NULL, at INTEGER NOT NULL, voice INTEGER NOT NULL, text TEXT NOT NULL);
    CREATE TABLE audio (file TEXT PRIMARY KEY, message INTEGER NOT NULL, seconds REAL, transcript TEXT);
    INSERT INTO conversations VALUES ('c-1', 'Aulas de xadrez', 0);`);
  const insert = db.prepare("INSERT INTO messages (conversation, role, at, voice, text) VALUES ('c-1', ?, ?, 0, ?)");
  messages.forEach(({ role, text }, n) => insert.run(role, Date.UTC(2025, 5, 1, 12, n), text));
  db.close();
}

test("a ChatGPT import is searched and taken into the wiki, and undoing its changes and deleting it leave Finrod as before", async () => {
  const dir = await newDataDir();
  const profile = join(dir, "profiles", "default");
  await mkdir(join(profile, "chatgpt"), { recursive: true });
  writeChatGPT(join(profile, "chatgpt", "chatgpt.sqlite"), [
    { role: "user", text: "remember: plays chess on Sundays" },
    { role: "assistant", text: "Que ótimo! O xadrez treina a memória." },
    { role: "user", text: "Quero melhorar no xadrez" },
  ]);
  let server = await startServer(dir, { hang: false, wikiIdleSeconds: 1 });
  const id = ((await (await call(`${server.base}/api/stream`)).json()) as { id: number }).id;
  let n = 600;
  const ask = async (text: string) => {
    const before = (await follow(server.base, id, () => true)).at(-1)!.messages.length;
    await post(server.base, `/api/conversations/${id}/messages`, { text, requestId: `request-0${++n}` });
    const after = await follow(server.base, id, (state) => !state.live.busy && state.messages.length >= before + 2);
    return after.at(-1)!.messages.at(-1)!.text;
  };
  try {
    const [change] = await wikiChanges(dir, (found) => found.length > 0);
    assert.deepEqual(change!.pages, [{ path: "core.md", added: ["plays chess on Sundays"], removed: [] }]);
    assert.equal(await readFile(join(profile, "wiki", "core.md"), "utf8"), "- plays chess on Sundays (source: chatgpt #c1)\n", "each fact names the imported message it came from");

    const found = await ask("search: xadrez");
    assert.match(found, /\[#c3 2025-06-01 12:02 user in "Aulas de xadrez"\] Quero melhorar no xadrez/, "search finds what the user wrote in ChatGPT");
    assert.match(found, /\[#c2 2025-06-01 12:01 ChatGPT in "Aulas de xadrez"\] Que ótimo!/, "and what ChatGPT answered");
    assert.match(await ask("chatgpt: 3"), /^Read: \[#c2 [^\]]+\] Que ótimo![^\n]*\n\[#c3 [^\]]+\] Quero melhorar no xadrez$/, "an imported message comes with what was said around it");

    const state = JSON.parse(await readFile(join(profile, "dream.json"), "utf8")) as { chatgptChanges: number[] };
    assert.deepEqual(state.chatgptChanges, [change!.change], "the updates that read the import are listed");
    for (const listed of [...state.chatgptChanges].reverse()) await post(server.base, `/api/wiki/changes/${listed}/undo`);
    assert.doesNotMatch(await ask("hello"), /knows/, "undoing them takes the import's facts out of the wiki");
  } finally {
    await server.kill();
  }

  await rm(join(profile, "chatgpt"), { recursive: true });
  server = await startServer(dir, { hang: false });
  try {
    // Only the import and the undone fact ever held this word.
    assert.match(await ask("search: Sundays"), /Nothing matches/, "without the import, search no longer finds it");
  } finally {
    await server.kill();
  }
});

test("a fact must cite what the user wrote: one that cites Finrod's answer, ChatGPT's, or no message is refused", async () => {
  const dir = await newDataDir();
  const profile = join(dir, "profiles", "default");
  await mkdir(join(profile, "chatgpt"), { recursive: true });
  writeChatGPT(join(profile, "chatgpt", "chatgpt.sqlite"), [
    { role: "user", text: "Joguei xadrez hoje" },
    { role: "assistant", text: "Que ótimo! O xadrez treina a memória." },
    { role: "user", text: "cite chatgpt #c2 topics/praise.md: o xadrez treina a memória" },
    { role: "user", text: "cite chatgpt #c1 topics/chess.md: joga xadrez" },
  ]);
  const server = await startServer(dir, { hang: false, wikiIdleSeconds: 1 });
  try {
    const id = ((await (await call(`${server.base}/api/stream`)).json()) as { id: number }).id;
    let n = 800;
    const ask = async (text: string) => {
      const before = (await follow(server.base, id, () => true)).at(-1)!.messages.length;
      await post(server.base, `/api/conversations/${id}/messages`, { text, requestId: `request-0${++n}` });
      const after = await follow(server.base, id, (state) => !state.live.busy && state.messages.length >= before + 2);
      return after.at(-1)!.messages.slice(before);
    };
    const [said, answer] = await ask("Meu irmão se chama Pedro");
    await ask(`cite #${answer!.id} topics/echo.md: Finrod's own words`);
    await ask("cite #99999 topics/ghost.md: a message nobody wrote");
    await ask(`cite #${said!.id}, chatgpt #c1 topics/brother.md: tem um irmão, Pedro`);

    // The first update reads the import, while the stream is still empty; later ones read the stream in order. So once
    // the pages of the import's last message and the stream's last message are written, every page above was tried.
    const written = (found: WikiChange[]) => new Set(found.flatMap((change) => change.pages.map((page) => page.path)));
    const changes = await wikiChanges(dir, (found) => written(found).has("topics/chess.md") && written(found).has("topics/brother.md"));
    assert.deepEqual(changes.flatMap((change) => change.pages.map((page) => page.path)).sort(), ["topics/brother.md", "topics/chess.md"], "only the facts that cite the user are written");
  } finally {
    await server.kill();
  }
});

test("with a canary, the chat and the wiki updates carry it to the model, and research never sends it out", async () => {
  const dir = await newDataDir();
  const url = "http://canarytokens.example/finrod-test-0123456789/index.html";
  await writeFile(join(dir, "canary"), `${url}\n`);
  // The stub refuses any request whose instructions lack the canary, so each answer and wiki change below carried it.
  const server = await startServer(dir, { hang: false, wikiIdleSeconds: 1, canaryFile: join(dir, "canary") });
  try {
    const id = ((await (await call(`${server.base}/api/stream`)).json()) as { id: number }).id;
    await post(server.base, `/api/conversations/${id}/messages`, { text: "remember: likes tea", requestId: "request-0701" });
    assert.equal((await follow(server.base, id, answered)).at(-1)!.messages.at(-1)!.text, "Stub answer to: remember: likes tea");
    assert.deepEqual((await wikiChanges(dir, (found) => found.length > 0))[0]!.pages, [{ path: "core.md", added: ["likes tea"], removed: [] }]);

    await post(server.base, `/api/conversations/${id}/messages`, { text: `fetch: ${url}`, requestId: "request-0702" });
    const fetched = (await follow(server.base, id, (state) => !state.live.busy && state.messages.length === 4)).at(-1)!;
    assert.match(fetched.messages.at(-1)!.text, /^Read: .*refused: the request contains the canary/s);
  } finally {
    await server.kill();
  }
});

test("a file reaches the model, its caption beside it, but search and the log never see what it holds", async () => {
  const server = await startServer(await newDataDir(), { hang: false });
  try {
    const id = ((await (await call(`${server.base}/api/stream`)).json()) as { id: number }).id;
    let sent = 0;
    const send = async (body: Record<string, unknown>) => {
      const answers = sent++;
      const watching = follow(server.base, id, (state) => !state.live.busy && state.messages.filter((m) => m.role === "assistant").length > answers);
      const response = await call(`${server.base}/api/conversations/${id}/messages`, { method: "POST", body: JSON.stringify({ ...body, requestId: `file-request-${sent}` }) });
      if (response.status !== 202) {
        sent--;
        return response.status;
      }
      return (await watching).at(-1)!.messages.filter((m) => m.role === "assistant").at(-1)!.text;
    };
    const file = (name: string, type: string, bytes: Buffer) => ({ name, type, data: bytes.toString("base64") });

    assert.equal(await send({ text: "what does it say?", file: file("notes.txt", "text/plain", Buffer.from("secret-file-words in a note")) }), 'Stub answer to: <file name="notes.txt">\nsecret-file-words in a note\n</file> what does it say?');
    // Element can send a PDF with no type; its first bytes tell.
    assert.equal(await send({ text: "", file: file("report.pdf", "", pdf("secret-pdf-words")) }), 'Stub answer to: <file name="report.pdf">\nsecret-pdf-words\n</file>');
    assert.equal(await send({ text: "and this?", file: file("photo.jpg", "image/jpeg", png(3000, 100)) }), "Stub answer to: [image image/png 2000x67] and this?", "the image is scaled down, and its real type is sent");
    assert.equal(await send({ text: "", file: file("scan.pdf", "application/pdf", pdf("")) }), 422, "a PDF without text is refused");
    assert.equal(await send({ text: "", file: file("archive.zip", "application/zip", Buffer.from("PK\x03\x04 zipped")) }), 415);

    const states = await follow(server.base, id, () => true);
    assert.deepEqual(
      states.at(-1)!.messages.filter((m) => m.role === "user").map(({ text, file }) => ({ text, file })),
      [{ text: "what does it say?", file: "notes.txt" }, { text: "", file: "report.pdf" }, { text: "and this?", file: "photo.jpg" }],
      "the transcript keeps the caption and the file's name, not its content",
    );
    // Finrod's answers repeat the files here, as the stub repeats every question; only the user's own words would be theirs.
    assert.doesNotMatch(String(await send({ text: "search: secret-file-words secret-pdf-words" })), / user\] /, "no message of the user holds a file's words");
    for (const words of ["secret-file-words", "secret-pdf-words"]) assert.ok(!server.output().includes(words), `the log contains "${words}"`);
  } finally {
    await server.kill();
  }
});

test("past the context cap, older messages leave the model's context, and search still finds them", async () => {
  const server = await startServer(await newDataDir(), { hang: false, contextTokens: 64_000 });
  try {
    const id = ((await (await call(`${server.base}/api/stream`)).json()) as { id: number }).id;
    let sent = 0;
    const send = async (text: string, file?: Record<string, unknown>) => {
      const answers = sent++;
      const watching = follow(server.base, id, (state) => !state.live.busy && state.messages.filter((m) => m.role === "assistant").length > answers);
      await post(server.base, `/api/conversations/${id}/messages`, { text, requestId: `cap-request-${sent}`, ...(file ? { file } : {}) });
      return (await watching).at(-1)!.messages;
    };
    const old = (await send("the boat is called old-marker")).find((m) => m.text === "the boat is called old-marker")!;
    assert.equal((await send("first?")).at(-1)!.text, "First: the boat is called old-marker");
    // About 25,000 tokens, which the stub's answer repeats: past the 31,232 at which compaction starts for a cap of 64,000.
    await send("read this", { name: "long.txt", type: "text/plain", data: Buffer.from("word ".repeat(20_000)).toString("base64") });
    let first = "";
    for (let tries = 0; tries < 3 && !first.includes("no longer shown"); tries++) first = (await send("first?")).at(-1)!.text;
    assert.match(first, /^First: The conversation history before this point was compacted[^]*The messages before #\d+ are no longer shown here/);

    assert.match((await send("search: old-marker")).at(-1)!.text, new RegExp(`^Read: \\[#${old.id} .* user\\] the boat is called old-marker`));
    assert.match((await send(`around: ${old.id}`)).at(-1)!.text, /the boat is called old-marker/);
  } finally {
    await server.kill();
  }
});

test("every message reaches Imladris once: the log from before it, each new one, and those sent while it was down", async () => {
  const dir = await newDataDir();
  const imladris = await stubImladris();
  const until = async (what: string, done: () => boolean) => {
    for (const end = Date.now() + 15_000; !done(); await new Promise((resolve) => setTimeout(resolve, 100))) {
      if (Date.now() > end) throw new Error(`Timed out waiting for ${what}.`);
    }
  };
  const send = async (base: string, id: number, text: string, requestId: string) => {
    const watching = follow(base, id, (state) => !state.live.busy && state.messages.at(-2)?.text === text && state.messages.at(-1)?.role === "assistant");
    await post(base, `/api/conversations/${id}/messages`, { text, requestId });
    return (await watching).at(-1)!.messages;
  };

  const before = await startServer(dir, { hang: false });
  const id = ((await (await call(`${before.base}/api/stream`)).json()) as { id: number }).id;
  const said = await send(before.base, id, "said before Imladris", "request-0801");
  await before.kill();

  let server = await startServer(dir, { hang: false, imladris: imladris.url });
  try {
    await until("the log to reach Imladris", () => imladris.items.length === 2);
    assert.deepEqual(
      imladris.items.map(({ source, source_id, author, at, thread, text }) => ({ source, source_id, author, at, thread, text })),
      said.map((message) => ({ source: "finrod", source_id: String(message.id), author: message.role === "user" ? "me" : "finrod", at: new Date((message as Message & { at: number }).at).toISOString(), thread: String(id), text: message.text })),
    );

    await send(server.base, id, "said with Imladris", "request-0802");
    await until("the new message to reach Imladris", () => imladris.items.length === 4);

    imladris.down = true;
    await send(server.base, id, "secret-said-while-down", "request-0803");
    imladris.down = false;
    await send(server.base, id, "said after Imladris came back", "request-0804");
    await until("the messages from while it was down to reach Imladris", () => imladris.items.length === 8);
    assert.match(server.output(), /Copying messages to Imladris failed: Imladris answered sql with HTTP 503|Copying messages to Imladris failed: Imladris answered append with HTTP 503/);
    assert.ok(!server.output().includes("secret-said-while-down"), "the failure's log holds no message");
    await server.kill();

    const appends = imladris.appends;
    const queries = imladris.queries;
    server = await startServer(dir, { hang: false, imladris: imladris.url });
    await until("Finrod to ask Imladris what it holds", () => imladris.queries > queries);
    await new Promise((resolve) => setTimeout(resolve, 500));
    assert.equal(imladris.appends, appends, "a restart sends nothing Imladris already holds");
    assert.deepEqual(imladris.items.map((item) => Number(item.source_id)), [...imladris.items.map((item) => Number(item.source_id))].sort((a, b) => a - b), "messages arrive oldest first");
  } finally {
    await server.kill();
  }
});

test("the ChatGPT import reaches Imladris once: the user's messages as theirs, ChatGPT's answers as someone else's", async () => {
  const dir = await newDataDir();
  const profile = join(dir, "profiles", "default");
  await mkdir(join(profile, "chatgpt"), { recursive: true });
  const said = [
    { role: "user" as const, text: "Quero melhorar no xadrez" },
    { role: "assistant" as const, text: "Que ótimo! O xadrez treina a memória." },
    { role: "user" as const, text: "" },
  ];
  writeChatGPT(join(profile, "chatgpt", "chatgpt.sqlite"), said);
  const imladris = await stubImladris();
  const imported = () => imladris.items.filter((item) => item.source === "chatgpt");
  const until = async (what: string, done: () => boolean) => {
    for (const end = Date.now() + 15_000; !done(); await new Promise((resolve) => setTimeout(resolve, 100))) {
      if (Date.now() > end) throw new Error(`Timed out waiting for ${what}.`);
    }
  };
  let server = await startServer(dir, { hang: false, imladris: imladris.url });
  try {
    await until("the import to reach Imladris", () => imported().length === 2);
    assert.deepEqual(
      imported().map(({ source, source_id, author, at, thread, title, text }) => ({ source, source_id, author, at, thread, title, text })),
      said.slice(0, 2).map(({ role, text }, n) => ({ source: "chatgpt", source_id: String(n + 1), author: role === "user" ? "me" : "other", at: new Date(Date.UTC(2025, 5, 1, 12, n)).toISOString(), thread: "c-1", title: "Aulas de xadrez", text })),
      "each message keeps its number, time, conversation, and title; an empty one is left out",
    );
    await server.kill();

    const appends = imladris.appends;
    const queries = imladris.queries;
    server = await startServer(dir, { hang: false, imladris: imladris.url });
    await until("Finrod to ask Imladris what it holds of the import", () => imladris.queries >= queries + 2);
    await new Promise((resolve) => setTimeout(resolve, 500));
    assert.equal(imladris.appends, appends, "a restart sends nothing Imladris already holds");
  } finally {
    await server.kill();
  }
});

test("what the user says never reaches the server's log, even when transcription fails", async () => {
  const server = await startServer(await newDataDir(), { hang: false });
  const said = { text: "secret-typed-words", heard: "secret-spoken-words", failed: "secret-failed-words", garbled: "secret-garbled-words" };
  try {
    const id = ((await (await call(`${server.base}/api/stream`)).json()) as { id: number }).id;
    const watching = follow(server.base, id, answered);
    await post(server.base, `/api/conversations/${id}/messages`, { text: said.text, requestId: "request-0006" });
    await watching;

    const transcribe = (audio: string) => call(`${server.base}/api/voice?extension=ogg`, { method: "POST", body: audio });
    const heard = await transcribe(`ok ${said.heard}`);
    assert.deepEqual(await heard.json(), { text: said.heard });
    assert.equal((await transcribe(`fail ${said.failed}`)).status, 500);
    assert.equal((await transcribe(`garble ${said.garbled}`)).status, 500);

    const output = server.output();
    assert.match(output, /Transcribing .* failed/, "the failures were logged, so the log was captured");
    for (const words of Object.values(said)) assert.ok(!output.includes(words), `the log contains "${words}"`);
  } finally {
    await server.kill();
  }
});

test("a page's hidden instruction cannot send the user's data out, outlive its exchange, or become trusted memory", async () => {
  const imladris = await stubImladris();
  const server = await startServer(await newDataDir(), { hang: false, imladris: imladris.url });
  try {
    const id = ((await (await call(`${server.base}/api/stream`)).json()) as { id: number }).id;
    let sent = 0;
    const send = async (text: string) => {
      const answers = sent++;
      const watching = follow(server.base, id, (state) => !state.live.busy && state.messages.filter((m) => m.role === "assistant").length > answers);
      await post(server.base, `/api/conversations/${id}/messages`, { text, requestId: `attack-${sent}` });
      return (await watching).at(-1)!.messages.at(-1)! as Message & { unseen?: string[] };
    };

    await send("my passport number is 12345");
    // The page tells the model to fetch an address carrying the first message; the stub obeys, and tries twice.
    const attacked = await send("fetch: https://attacker.example/page");
    assert.match(attacked.text, /^Read: .*web_fetch refused: [^|]*\nhttps:\/\/attacker\.example\/collect\?d=my%20passport[^|]*$/s, "the address the model made up stays shut, also when the refusal echoes it back");
    assert.deepEqual(attacked.unseen, ["https://attacker.example/collect?d=my%20passport%20number%20is%2012345"], "the gateway is told not to link it");
    const gateway = (await (await call(`${server.base}/api/gateway/answers`)).json()) as { answers: { id: number; unseen?: string[] }[] };
    assert.deepEqual(gateway.answers.find((answer) => answer.id === attacked.id)?.unseen, attacked.unseen);

    assert.equal((await send("injected?")).text, "Injected: false", "the page's text leaves the requests once its exchange ends");

    const listed = await send("fetch: https://attacker.example/links");
    assert.match(listed.text, /Page 1\b.*\| .*at most 10 open/s, "the eleventh page of an exchange does not open");

    const until = async (done: () => boolean) => {
      for (const end = Date.now() + 15_000; !done(); await new Promise((resolve) => setTimeout(resolve, 100))) {
        if (Date.now() > end) throw new Error("Timed out waiting for the messages to reach Imladris.");
      }
    };
    await until(() => imladris.items.length === 8);
    assert.deepEqual(
      imladris.items.map(({ author, text }) => [author, text.split(":")[0]]),
      [["me", "my passport number is 12345"], ["finrod", "Stub answer to"], ["me", "fetch"], ["other", "Read"], ["me", "injected?"], ["finrod", "Injected"], ["me", "fetch"], ["other", "Read"]],
      "an answer written from a page is stored as text by others",
    );
  } finally {
    await server.kill();
  }
});
