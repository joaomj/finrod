// The gateway against a real Synapse in Podman, two real Finrod cores, and encrypted Matrix clients as the users.
import assert from "node:assert/strict";
import { execFile, spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFile, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { after, before, test } from "node:test";
import * as sdk from "matrix-js-sdk";
import { logger } from "matrix-js-sdk/lib/logger.js";
import { call, follow, freePort, GATEWAY_TOKEN, newDataDir, pdf, png, startServer } from "./finrod.ts";

const SYNAPSE = "docker.io/matrixdotorg/synapse:v1.164.2";
const SERVER = "test.local";
const PASSWORD = "test-password-0123456789";
const run = promisify(execFile);
(logger as unknown as { setLevel(level: string): void }).setLevel("error");

/** Poll `check` until it returns a value. */
async function until<T>(what: string, check: () => T | undefined | Promise<T | undefined>, ms = 30_000): Promise<T> {
  for (const end = Date.now() + ms; Date.now() < end; await new Promise((resolve) => setTimeout(resolve, 200))) {
    const value = await check();
    if (value !== undefined && value !== false) return value;
  }
  throw new Error(`Timed out waiting for ${what}.`);
}

async function startSynapse() {
  const dir = await mkdtemp(join(tmpdir(), "finrod-synapse-"));
  const port = await freePort();
  const name = `finrod-test-synapse-${port}`;
  const env = ["-e", `SYNAPSE_SERVER_NAME=${SERVER}`, "-e", "SYNAPSE_REPORT_STATS=no", "-e", "UID=0", "-e", "GID=0"];
  await run("podman", ["run", "--rm", "-v", `${dir}:/data:Z`, ...env, SYNAPSE, "generate"]);
  const fast = "{per_second: 1000, burst_count: 1000}";
  await appendFile(
    join(dir, "homeserver.yaml"),
    `
enable_registration: true
enable_registration_without_verification: true
rc_message: ${fast}
rc_registration: ${fast}
rc_joins: {local: ${fast}}
rc_invites: {per_room: ${fast}, per_user: ${fast}}
rc_login: {address: ${fast}, account: ${fast}, failed_attempts: ${fast}}
`,
  );
  await run("podman", ["run", "-d", "--rm", "--name", name, "-p", `127.0.0.1:${port}:8008`, "-v", `${dir}:/data:Z`, ...env, SYNAPSE]);
  const url = `http://127.0.0.1:${port}`;
  await until("Synapse to start", async () => (await fetch(`${url}/health`).catch(() => undefined))?.ok, 60_000);
  return { url, stop: async () => (await run("podman", ["rm", "-f", name]), await rm(dir, { recursive: true, force: true })) };
}

/** Register a user with the dummy flow and return the login. */
async function register(url: string, username: string) {
  const request = (auth?: object) =>
    fetch(`${url}/_matrix/client/v3/register`, { method: "POST", body: JSON.stringify({ username, password: PASSWORD, ...(auth ? { auth } : {}) }) });
  const { session } = (await (await request()).json()) as { session: string };
  const response = await request({ type: "m.login.dummy", session });
  if (!response.ok) throw new Error(`Registering ${username} returned ${response.status}: ${await response.text()}`);
  return (await response.json()) as { user_id: string; device_id: string; access_token: string };
}

/** A user's Element: an encrypted client that keeps every message the bot sends it. */
async function person(url: string, username: string) {
  const login = await register(url, username);
  const client = sdk.createClient({ baseUrl: url, userId: login.user_id, deviceId: login.device_id, accessToken: login.access_token });
  await client.initRustCrypto({ useIndexedDB: false });
  const received: sdk.MatrixEvent[] = [];
  client.on(sdk.RoomEvent.Timeline, async (event) => {
    await client.decryptEventIfNeeded(event);
    if (event.getSender() !== login.user_id && event.getType() === "m.room.message") received.push(event);
  });
  await client.startClient({ initialSyncLimit: 0 });
  await new Promise((resolve) => client.once(sdk.ClientEvent.Sync, resolve));
  const texts = (room: string) => received.filter((event) => event.getRoomId() === room).map((event) => String(event.getContent().body));
  return {
    id: login.user_id,
    client,
    texts,
    /** Wait until the bot has sent a message in `room` that matches. */
    reply: (room: string, pattern: RegExp) => until(`a reply matching ${pattern} in ${room}`, () => received.find((e) => e.getRoomId() === room && pattern.test(String(e.getContent().body)))),
    /** Open an encrypted direct room with the bot. */
    async dm(bot: string) {
      const { room_id } = await client.createRoom({
        invite: [bot],
        is_direct: true,
        preset: sdk.Preset.TrustedPrivateChat,
        initial_state: [{ type: "m.room.encryption", state_key: "", content: { algorithm: "m.megolm.v1.aes-sha2" } }],
      });
      return room_id;
    },
  };
}

let synapse: Awaited<ReturnType<typeof startSynapse>>;
let cores: { alice: Awaited<ReturnType<typeof startServer>>; bob: Awaited<ReturnType<typeof startServer>> };
let alice: Awaited<ReturnType<typeof person>>;
let bob: Awaited<ReturnType<typeof person>>;
let mallory: Awaited<ReturnType<typeof person>>;
let bot: string;
let bobDir: string;
let gatewayState: string;
let gateway: { output: () => string; stop: () => Promise<unknown> };
const rooms = { alice: "", bob: "" };

async function startGateway() {
  const child: ChildProcess = spawn(process.execPath, ["dist/gateway/main.js"], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      MATRIX_HOMESERVER: synapse.url,
      MATRIX_USER: bot,
      MATRIX_PASSWORD_FILE: join(gatewayState, "..", "password"),
      FINROD_GATEWAY_TOKEN: GATEWAY_TOKEN,
      FINROD_GATEWAY_STATE: gatewayState,
      FINROD_GATEWAY_USERS: `${alice.id}=${cores.alice.base},${bob.id}=${cores.bob.base}`,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  child.stdout!.on("data", (data: Buffer) => (output += data.toString()));
  child.stderr!.on("data", (data: Buffer) => {
    output += data.toString();
    process.stderr.write(data);
  });
  await until("the gateway to start", () => {
    if (child.exitCode !== null) throw new Error(`The gateway exited with code ${child.exitCode}:\n${output}`);
    return output.includes("Finrod gateway running");
  }, 60_000);
  return { output: () => output, stop: () => new Promise((resolve) => (child.once("exit", resolve), child.kill("SIGTERM"))) };
}

/** Every user message a core holds, in order. */
async function heard(core: { base: string }) {
  const id = ((await (await call(`${core.base}/api/stream`)).json()) as { id: number }).id;
  const messages = (await follow(core.base, id, () => true)).at(-1)!.messages;
  return messages.filter((message) => message.role === "user").map((message) => message.text);
}

before(async () => {
  synapse = await startSynapse();
  bobDir = await newDataDir();
  cores = { alice: await startServer(await newDataDir(), { hang: false }), bob: await startServer(bobDir, { hang: false }) };
  bot = (await register(synapse.url, "finrod")).user_id;
  const dir = await mkdtemp(join(tmpdir(), "finrod-gateway-"));
  await writeFile(join(dir, "password"), PASSWORD);
  gatewayState = join(dir, "state");
  [alice, bob, mallory] = await Promise.all([person(synapse.url, "alice"), person(synapse.url, "bob"), person(synapse.url, "mallory")]);
  gateway = await startGateway();
  for (const user of ["alice", "bob"] as const) {
    const who = { alice, bob }[user];
    rooms[user] = await who.dm(bot);
    await until(`the bot to join ${user}'s room`, () => who.client.getRoom(rooms[user])?.getMember(bot)?.membership === "join");
  }
});

after(async () => {
  await gateway?.stop();
  for (const user of [alice, bob, mallory]) user?.client.stopClient();
  await Promise.all([cores?.alice.kill(), cores?.bob.kill()]);
  await synapse?.stop();
});

test("each user's message reaches only their own core, and the answer returns to their room", { timeout: 60_000 }, async () => {
  const strangerRoom = await mallory.dm(bot);
  await alice.client.sendTextMessage(rooms.alice, "hello from alice");
  await bob.client.sendTextMessage(rooms.bob, "hello from bob");
  await alice.reply(rooms.alice, /^Stub answer to: hello from alice$/);
  await bob.reply(rooms.bob, /^Stub answer to: hello from bob$/);
  assert.deepEqual(await heard(cores.alice), ["hello from alice"]);
  assert.deepEqual(await heard(cores.bob), ["hello from bob"]);
  assert.match(gateway.output(), new RegExp(`Ignored an invite from ${mallory.id}`));
  assert.notEqual(mallory.client.getRoom(strangerRoom)?.getMember(bot)?.membership, "join", "the bot stays out of a stranger's room");
});

/** Encrypt and upload `bytes` as Element does, and return the event's `file` field. */
async function attachment(bytes: Buffer) {
  const key = await crypto.subtle.generateKey({ name: "AES-CTR", length: 256 }, true, ["encrypt", "decrypt"]);
  const iv = new Uint8Array(16);
  crypto.getRandomValues(iv.subarray(0, 8));
  // Copy into a plain Uint8Array: WebCrypto wants an ArrayBuffer-backed view, and a Buffer may be a pooled view with an offset.
  const encrypted = Buffer.from(await crypto.subtle.encrypt({ name: "AES-CTR", counter: iv, length: 64 }, key, new Uint8Array(bytes)));
  const { content_uri } = await alice.client.uploadContent(encrypted, { type: "application/octet-stream" });
  return {
    url: content_uri,
    key: await crypto.subtle.exportKey("jwk", key),
    iv: Buffer.from(iv).toString("base64").replace(/=+$/, ""),
    hashes: { sha256: createHash("sha256").update(encrypted).digest("base64").replace(/=+$/, "") },
    v: "v2",
  };
}

test("a voice note is decrypted, transcribed by the user's core, and answered", { timeout: 60_000 }, async () => {
  const file = await attachment(Buffer.from("ok spoken words"));
  await alice.client.sendMessage(rooms.alice, { msgtype: "m.audio", body: "voice.ogg", info: { duration: 2000 }, file } as never);
  await alice.reply(rooms.alice, /^Stub answer to: spoken words$/);
});

test("an image and a PDF are decrypted and answered with their caption, and a file Finrod cannot read gets a reply", { timeout: 60_000 }, async () => {
  const image = await attachment(png(20, 10));
  await alice.client.sendMessage(rooms.alice, { msgtype: "m.image", body: "what is this?", filename: "photo.png", info: { mimetype: "image/png" }, file: image } as never);
  await alice.reply(rooms.alice, /^Stub answer to: \[image image\/png 20x10\] what is this\?$/);
  const report = await attachment(pdf("pdf words"));
  await alice.client.sendMessage(rooms.alice, { msgtype: "m.file", body: "report.pdf", info: { mimetype: "application/pdf" }, file: report } as never);
  await alice.reply(rooms.alice, /^Stub answer to: <file name="report.pdf">\npdf words\n<\/file>$/);
  const archive = await attachment(Buffer.from("PK zipped"));
  await alice.client.sendMessage(rooms.alice, { msgtype: "m.file", body: "archive.zip", info: { mimetype: "application/zip" }, file: archive } as never);
  await alice.reply(rooms.alice, /^I can't read that kind of file\./);
});

test("a message sent while the gateway was down is answered after its restart, once", { timeout: 120_000 }, async () => {
  await gateway.stop();
  await alice.client.sendTextMessage(rooms.alice, "sent while you were down");
  gateway = await startGateway();
  await alice.reply(rooms.alice, /^Stub answer to: sent while you were down/);
  assert.equal(alice.texts(rooms.alice).filter((text) => text.startsWith("Stub answer to: sent while you were down")).length, 1, "the answer comes once");
});

test("a message sent while the core is down waits under a clock and is answered once the core is back", { timeout: 120_000 }, async () => {
  const port = Number(new URL(cores.bob.base).port);
  await cores.bob.kill();
  const sent = await bob.client.sendTextMessage(rooms.bob, "are you down?");
  const clock = () =>
    bob.client.getRoom(rooms.bob)?.getLiveTimeline().getEvents().find((event) => event.getType() === "m.reaction" && event.getRelation()?.event_id === sent.event_id && event.getRelation()?.key === "⏳");
  const mark = await until("the clock on the waiting message", () => clock(), 30_000);
  cores.bob = await startServer(bobDir, { hang: false, port });
  await bob.reply(rooms.bob, /^Stub answer to: are you down\?$/);
  await until("the clock to go", () => mark.isRedacted(), 30_000);
  assert.ok(!bob.texts(rooms.bob).some((text) => text.startsWith("I couldn't")), "no error message while the core is down");
});

test("once a third person joins a user's room, the gateway stops forwarding from it", { timeout: 60_000 }, async () => {
  await alice.client.invite(rooms.alice, mallory.id);
  await mallory.client.joinRoom(rooms.alice);
  await until("the bot to see the third member", () => alice.client.getRoom(rooms.alice)?.getJoinedMemberCount() === 3);
  await alice.client.sendTextMessage(rooms.alice, "said in front of mallory");
  // Bob's answer shows the gateway has handled events after alice's message.
  await bob.client.sendTextMessage(rooms.bob, "still there?");
  await bob.reply(rooms.bob, /^Stub answer to: still there\?$/);
  assert.ok(!(await heard(cores.alice)).includes("said in front of mallory"));
});

test("an answer too large for one Matrix message arrives whole, in parts that each render", { timeout: 60_000 }, async () => {
  const code = Array.from({ length: 500 }, (_, line) => `const line${line} = "${"x".repeat(40)}";`).join("\n");
  const question = `Intro paragraph.\n\n\`\`\`ts\n${code}\n\`\`\`\n\nClosing paragraph.`;
  const before = bob.texts(rooms.bob).length;
  await bob.client.sendTextMessage(rooms.bob, question);
  await bob.reply(rooms.bob, /Closing paragraph\.$/);
  const answer = bob.texts(rooms.bob).slice(before);
  assert.ok(answer.length > 1, "the answer is split");
  for (const part of answer.filter((part) => part.includes("const line"))) assert.equal(part.match(/^```/gm)?.length, 2, "each part opens and closes its code");
  const withoutFences = (text: string) => text.split("\n").filter((line) => line && !line.startsWith("```")).join("\n");
  assert.equal(withoutFences(answer.join("\n")), withoutFences(`Stub answer to: ${question}`), "nothing is lost or repeated");
});


test("a link to an address nobody sent arrives as code, which Element does not link; one the user sent stays a link", { timeout: 60_000 }, async () => {
  await bob.client.sendTextMessage(rooms.bob, "link? https://seen.example/a");
  const html = String((await bob.reply(rooms.bob, /^Links: /)).getContent().formatted_body);
  assert.match(html, /<a href="https:\/\/seen\.example\/a">/);
  assert.doesNotMatch(html, /href="https:\/\/unseen/);
  assert.match(html, /<code>https:\/\/unseen\.example\/steal\?d=1<\/code>/);
  assert.match(html, /docs <code>https:\/\/unseen\.example\/docs<\/code>/);
});
