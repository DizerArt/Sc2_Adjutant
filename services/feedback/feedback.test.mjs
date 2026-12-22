import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { parseReport, replayBytes, webhookEndpoint, discordMessage } from "./report.mjs";
import { openQueue } from "./queue.mjs";
import { createApi } from "./http.mjs";
import sharp from "sharp";

const sample = (fields = {}) => ({
  requestId: randomUUID(), category: "bug", section: "analysis", language: "ru",
  version: "1.1.11", message: "Тест отзыва\nMap test", contact: "", ...fields,
});
const hook = "https://discord.com/api/webhooks/123456789012345678/" + "x".repeat(32);

async function fixture(t, { proxy = false, previous = false } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "adjutant-feedback-"));
  const path = join(dir, "test.sqlite");
  if (previous) {
    const old = new DatabaseSync(path);
    old.exec("CREATE TABLE reports (id TEXT PRIMARY KEY, digest TEXT NOT NULL, created INTEGER NOT NULL, payload TEXT, screenshot BLOB, attempts INTEGER NOT NULL DEFAULT 0, retry_at INTEGER NOT NULL DEFAULT 0) STRICT");
    const report = sample();
    old.prepare("INSERT INTO reports VALUES (?,?,?,?,?,?,?)")
      .run(report.requestId, "existing", Date.UTC(2026, 11, 19), JSON.stringify(report), Buffer.from([255,216,255,217]), 2, 0);
    old.close();
  }
  let time = Date.UTC(2026, 11, 20);
  const clock = () => time;
  const calls = [];
  let respond = async () => new Response("{}", { status: 200 });
  function open() {
    return openQueue(path, webhookEndpoint(hook), {
      clock, deliver: async (url, options) => {
        calls.push({ url, options });
        return respond();
      },
    });
  }
  let queue = open();
  const api = createApi({
    accept: (...args) => queue.accept(...args), pending: () => queue.pending(),
  }, { clock, behindProxy: proxy });
  api.listen(0, "127.0.0.1");
  await once(api, "listening");
  const base = "http://127.0.0.1:" + api.address().port;
  const post = (body, headers = {}) => fetch(base + "/v1/feedback", {
    method: "POST", headers: { "content-type": "application/json", ...headers },
    body: typeof body === "string" || body instanceof Uint8Array ? body : JSON.stringify(body),
  });
  t.after(async () => {
    await new Promise(resolve => api.close(resolve));
    queue.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return {
    post, calls, base, flush: () => queue.flush(), pending: () => queue.pending(),
    restart() { queue.close(); queue = open(); },
    setReply(fn) { respond = fn; }, advance(ms) { time += ms; },
    stored() {
      const db = new DatabaseSync(path, { readOnly: true });
      try { return db.prepare("SELECT * FROM reports").all(); } finally { db.close(); }
    },
  };
}

test("HTTP acknowledges durable storage before delivery and deduplicates retries after restart", async t => {
  const f = await fixture(t);
  const data = sample({ contact: "player@example.org" });
  const result = await f.post(data);
  assert.equal(result.status, 202);
  assert.deepEqual(await result.json(), { id: data.requestId });
  assert.equal(f.pending(), 1);
  assert.equal(f.calls.length, 0);
  f.restart();
  assert.equal(f.pending(), 1);
  assert.equal((await f.post(data)).status, 202);
  assert.equal((await f.post({ ...data, message: "changed" })).status, 409);
  await Promise.all([f.flush(), f.flush()]);
  assert.equal(f.pending(), 0);
  assert.equal(f.calls.length, 1);
  const { url, options } = f.calls[0];
  assert.equal(url, hook + "?wait=true");
  assert.equal(options.redirect, "error");
  assert.equal(options.method, "POST");
  const sent = JSON.parse(options.body);
  assert.ok(sent.content.includes("FB-" + data.requestId.replaceAll("-", "").slice(0, 12).toUpperCase()));
  assert.ok(sent.content.includes(data.message) && sent.content.includes(data.contact));
  assert.equal(f.stored()[0].payload, null);
  f.restart();
  assert.equal((await f.post(data)).status, 202);
  await f.flush();
  assert.equal(f.calls.length, 1);
});

test("validation and boundaries reject extra data, malformed input, controls, oversize and secrets", async t => {
  const f = await fixture(t);
  for (const data of [
    {}, null, [], "bad json", new Uint8Array([0xff, 0x00, 0x01]),
    sample({ category: "__proto__" }), sample({ section: "injected" }), sample({ language: "jp" }),
    sample({ logs: "no" }), sample({ contact: undefined }), sample({ contact: "name\n@here" }),
    sample({ message: " \n " }), sample({ message: "🚀".repeat(601) }), sample({ contact: "a".repeat(101) }),
    sample({ message: "\ud800 invalid" }), sample({ message: "bad\u202e" }), sample({ contact: "sk-or-abcdef0123456789" }),
    sample({ message: hook }), sample({ version: "v7\nadmin" }), sample({ requestId: "123" }),
  ]) assert.equal((await f.post(data)).status, 400);
  assert.equal((await f.post("x".repeat(1572865))).status, 413);
  assert.equal((await f.post(sample(), { "content-type": "text/plain" })).status, 415);
  assert.equal((await f.post(sample(), { origin: "https://example.org" })).status, 403);
  assert.equal((await fetch(f.base + "/v1/feedback")).status, 405);
  assert.equal((await fetch(f.base + "/reports")).status, 404);
  const health = await fetch(f.base + "/healthz");
  assert.equal(health.headers.get("x-adjutant-replay"), "1");
  assert.deepEqual(await health.json(), { ok: true });
  assert.equal(f.pending(), 0);
  assert.equal(f.calls.length, 0);
});

test("Discord formatting contains mentions and markdown within a literal block", () => {
  const attack = String.fromCharCode(96).repeat(3) + "\n@everyone <@123> https://example.org";
  const report = parseReport(sample({ message: attack.padEnd(1200, "!"), contact: "@here".padEnd(100, "!") }));
  const sent = discordMessage(report, 0);
  assert.equal(sent.flags, 4);
  assert.deepEqual(sent.allowed_mentions, { parse: [] });
  assert.equal(sent.content.split(String.fromCharCode(96).repeat(3)).length - 1, 4);
  assert.ok(sent.content.length <= 2000);
  for (const url of ["https://example.org", hook + "?wait=false", hook.replace("https:", "http:"), hook.replace("discord.com", "discord.com.evil.invalid")])
    assert.throws(() => webhookEndpoint(url), /Invalid Discord/);
});

test("transient failures, Discord rate limits and recovery survive a restart", async t => {
  const f = await fixture(t);
  await f.post(sample());
  f.setReply(async () => new Response("", { status: 429, headers: { "retry-after": "13.25" } }));
  await f.flush();
  assert.equal(f.pending(), 1);
  f.restart();
  f.advance(13_249);
  await f.flush();
  assert.equal(f.calls.length, 1);
  f.advance(2);
  f.setReply(async () => { throw Error("offline"); });
  await f.flush();
  assert.equal(f.calls.length, 2);
  f.advance(10_001);
  f.setReply(async () => new Response("", { status: 503 }));
  await f.flush();
  assert.equal(f.pending(), 1);
  f.advance(20_001);
  f.setReply(async () => new Response("{}", { status: 200 }));
  await f.flush();
  assert.equal(f.pending(), 0);
  assert.equal(f.calls.length, 4);
});

test("rate limit ignores spoofed IPs by default but permits an idempotent retry", async t => {
  const f = await fixture(t);
  const first = sample();
  await f.post(first);
  for (let i = 0; i < 4; i++) assert.equal((await f.post(sample(), { "x-real-ip": "10.0.0." + i })).status, 202);
  const extra = await f.post(sample());
  assert.equal(extra.status, 429);
  assert.ok(extra.headers.get("retry-after"));
  assert.equal((await f.post(first)).status, 202);
  f.advance(10 * 60_000);
  assert.equal((await f.post(sample())).status, 202);
});

test("behind proxy, require the overwritten header and group IPv6 clients by /64", async t => {
  const f = await fixture(t, { proxy: true });
  assert.equal((await f.post(sample())).status, 403);
  for (let i = 1; i <= 5; i++)
    assert.equal((await f.post(sample(), { "x-real-ip": "2001:db8:0:1::" + i })).status, 202);
  assert.equal((await f.post(sample(), { "x-real-ip": "2001:db8:0:1::a" })).status, 429);
  assert.equal((await f.post(sample(), { "x-real-ip": "2001:db8:0:2::1" })).status, 202);
});

test("expired reports are purged even while the webhook is down", async t => {
  const f = await fixture(t);
  await f.post(sample());
  f.advance(7 * 86400_000);
  await f.flush();
  assert.equal(f.calls.length, 0);
  assert.deepEqual(f.stored(), []);
});

test("one screenshot is sanitized, queued across restart and delivered as one attachment", async t => {
  const f = await fixture(t);
  const bytes = await sharp({ create: { width: 900, height: 600, channels: 3, background: "#083b89" } })
    .withExif({ IFD0: { Artist: "private-profile" } }).jpeg().toBuffer();
  const data = sample({ screenshot: bytes.toString("base64") });
  const both = await Promise.all([f.post(data), f.post(data)]);
  assert.deepEqual(both.map(r => r.status), [202, 202]);
  assert.equal((await f.post({ ...data, screenshot: "changed" })).status, 409);
  assert.equal(f.pending(), 1);
  assert.ok(!f.stored()[0].payload.includes(data.screenshot));
  assert.ok(f.stored()[0].screenshot.length > 10);
  f.restart();
  await f.flush();
  assert.equal(f.calls.length, 1);
  const { body, headers } = f.calls[0].options;
  assert.equal(headers, undefined);
  assert.ok(body instanceof FormData);
  assert.deepEqual([...body.keys()], ["payload_json", "files[0]"]);
  const payload = JSON.parse(body.get("payload_json"));
  assert.deepEqual(payload.allowed_mentions, { parse: [] });
  assert.deepEqual(payload.attachments, [{ id: 0, filename: "screenshot.jpg" }]);
  assert.ok(!payload.content.includes(data.screenshot));
  const file = body.get("files[0]");
  assert.equal(file.name, "screenshot.jpg");
  assert.equal(file.type, "image/jpeg");
  const delivered = Buffer.from(await file.arrayBuffer());
  const info = await sharp(delivered).metadata();
  assert.ok((await sharp(bytes).metadata()).exif);
  assert.equal(info.exif, undefined);
  assert.equal(info.width, 900);
  assert.equal(info.height, 600);
  assert.equal(info.format, "jpeg");
  assert.equal(f.stored()[0].payload, null);
  assert.equal(f.stored()[0].screenshot, null);
  assert.equal(f.pending(), 0);
});

// A synthetic container with no actual game data or personal information.
function syntheticReplay(size = 4096) {
  const file = Buffer.alloc(size);
  file.write("MPQ\x1b", 0);
  file.writeUInt32LE(512, 4);
  file.writeUInt32LE(1024, 8);
  file.writeUInt32LE(115, 12);
  file.write("StarCraft II replay", 21);
  file.write("MPQ\x1a", 1024);
  file.writeUInt32LE(208, 1028);
  file.writeUInt32LE(size - 1024, 1032);
  file.writeUInt32LE(512, 1040);
  file.writeUInt32LE(1024, 1044);
  file.writeUInt32LE(32, 1048);
  file.writeUInt32LE(17, 1052);
  return file;
}

test("existing outbox upgrades in place and preserves pending deliveries", async t => {
  const f = await fixture(t, {previous: true});
  f.restart();
  const [old] = f.stored();
  assert.equal(old.attempts, 2);
  assert.equal(old.replay, null);
  assert.equal(old.screenshot.length, 4);
  await f.flush();
  assert.equal(f.calls[0].options.body.get("files[0]").name, "screenshot.jpg");
  assert.equal(f.pending(), 0);
});

test("replay delivery preserves bytes, uses the receipt for the name and clears the local copy", async t => {
  const f = await fixture(t);
  const bytes = syntheticReplay(1024*1024);
  const replay = {consent:true, data:bytes.toString("base64")};
  const data = sample({message:"AI Coach · Test", category:"other", replay});
  assert.equal((await f.post(data)).status, 202);
  assert.equal((await f.post({...data, replay: {...replay, data:syntheticReplay().toString("base64")}})).status, 409);
  const [row] = f.stored();
  assert.equal(row.screenshot, null);
  assert.ok(bytes.equals(row.replay));
  assert.equal(JSON.parse(row.payload).replay, undefined);
  f.restart();
  assert.equal((await f.post(data)).status, 202);
  await f.flush();
  const {body} = f.calls[0].options;
  assert.equal(f.calls.length, 1);
  assert.deepEqual([...body.keys()], ["payload_json", "files[0]"]);
  const meta = JSON.parse(body.get("payload_json"));
  const filename = "FB-" + data.requestId.replaceAll("-", "").slice(0,12).toUpperCase()+".SC2Replay";
  assert.deepEqual(meta.attachments,[{id:0,filename}]);
  assert.equal(body.get("files[0]").name, filename);
  assert.equal(body.get("files[0]").type, "application/octet-stream");
  assert.ok(bytes.equals(Buffer.from(await body.get("files[0]").arrayBuffer())));
  assert.equal(f.stored()[0].replay, null);
  assert.equal(f.stored()[0].payload, null);
  assert.equal(f.pending(), 0);
});

test("replays share the screenshot quota and expire with undelivered reports", async t => {
  const f = await fixture(t);
  const photo = await sharp({ create: { width: 40, height: 40, channels: 3, background: "#182b35" } })
    .jpeg().toBuffer();
  const first = sample({ screenshot: photo.toString("base64") });
  const replay = { consent: true, data: syntheticReplay().toString("base64") };
  assert.equal((await f.post(first)).status, 202);
  for (let i = 1; i < 64; i++) {
    if (i % 5 === 0) f.advance(600_001);
    assert.equal((await f.post(sample({ replay }))).status, 202);
  }
  f.restart();
  f.advance(600_001);
  assert.equal((await f.post(sample({ replay }))).status, 429);
  assert.equal((await f.post(sample({ screenshot: first.screenshot }))).status, 429);
  assert.equal((await f.post(first)).status, 202);
  assert.equal((await f.post(sample())).status, 202);
  assert.equal(f.pending(), 65);
  f.advance(7 * 86400_000 + 1);
  await f.flush();
  assert.equal(f.calls.length, 0);
  assert.equal(f.stored().length, 0);
  assert.equal((await f.post(sample({ replay }))).status, 202);
});

test("replays require explicit consent, exclusive attachment and valid bounded container", async t => {
  const f = await fixture(t);
  const data = syntheticReplay().toString("base64");
  for (const replay of [null, data, {data}, {consent:false,data}, {consent:1,data},
    {consent:true,data,name:"personal.SC2Replay"}, {consent:true,data:[data]}]) {
    assert.equal((await f.post(sample({replay}))).status,400);
  }
  assert.equal((await f.post(sample({replay:{consent:true,data},screenshot:"AA=="}))).status,400);
  for (const at of [0,4,8,12,21,1024,1028,1032,1040,1044,1048,1052]) {
    const malformed=syntheticReplay();
    malformed.writeUInt32LE(0xffffffff,at);
    assert.equal(replayBytes(malformed.toString("base64")), undefined);
  }
  for (const bad of [data+"=", "AB==", syntheticReplay(1048577).toString("base64"), Buffer.alloc(1300).toString("base64")]) {
    assert.equal((await f.post(sample({replay:{consent:true,data:bad}}))).status,422);
  }
  assert.equal(f.pending(),0);
  assert.equal(f.calls.length,0);
});

test("reject non-images, malformed JPEG, huge dimensions, extra fields or multiple attachments", async t => {
  const f = await fixture(t);
  const image = sharp({ create: { width: 2561, height: 50, channels: 3, background: "#406385" } });
  const oversized = (await image.jpeg().toBuffer()).toString("base64");
  const png = (await image.png().toBuffer()).toString("base64");
  assert.equal((await f.post(sample({ screenshot: [png] }))).status, 400);
  assert.equal((await f.post(sample({ screenshot: oversized, filename: "file.jpg" }))).status, 400);
  for (const screenshot of ["not an image", png, oversized, Buffer.from([255,216,255,1,2,255,217]).toString("base64"),
    Buffer.alloc(1048577).toString("base64")]) {
    assert.equal((await f.post(sample({ screenshot }))).status, 422);
  }
  assert.equal(f.pending(), 0);
  assert.equal(f.calls.length, 0);
});

test("a new message cannot bypass Discord's retry window after restarting", async t => {
  const f = await fixture(t);
  await f.post(sample());
  f.setReply(async () => new Response("", { status: 429, headers: { "retry-after": "120" } }));
  await f.flush();
  f.restart();
  await f.post(sample());
  f.advance(60_000);
  await f.flush();
  assert.equal(f.calls.length, 1);
  assert.equal(f.pending(), 2);
  f.setReply(async () => new Response("{}", { status: 200 }));
  f.advance(60_001);
  await f.flush();
  f.advance(1001);
  await f.flush();
  assert.equal(f.pending(), 0);
});
