// Contract test for the native sender and real receiver. Outbound requests never use the network.
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { createApi } from "../../../../services/feedback/http.mjs";
import { openQueue } from "../../../../services/feedback/queue.mjs";

const sharp = createRequire(new URL("../../../../services/feedback/package.json", import.meta.url))("sharp");
const screenshot = await sharp({ create: { width: 1280, height: 720, channels: 3, background: "#2b67af" } }).jpeg().toBuffer();
const posted = [];
let now = Date.now();
const queue = openQueue(":memory:", "mock:", {
  clock: () => now,
  deliver: async (_, options) => {
    const file = options.body.get("files[0]");
    const bytes = Buffer.from(await file.arrayBuffer());
    const payload = JSON.parse(options.body.get("payload_json"));
    assert.equal(payload.attachments[0].filename, file.name);
    if (file.name === "screenshot.jpg") {
      const image = await sharp(bytes).metadata();
      assert.equal(image.width, 1280);
      assert.equal(image.height, 720);
    } else {
      assert.equal(file.name, "FB-DA06D21110F6.SC2Replay");
      assert.equal(file.type, "application/octet-stream");
      assert.equal(bytes.length, 4096);
      assert.equal(bytes.toString("ascii", 21, 40), "StarCraft II replay");
      assert.doesNotMatch(JSON.stringify(payload), /private-path|ticket/);
    }
    posted.push(payload);
    return new Response("{}", { status: 200 });
  },
});
const server = createApi(queue);
server.listen(0, "127.0.0.1", () => console.log(JSON.stringify({
  port: server.address().port, screenshot: screenshot.toString("base64"),
})));
process.stdin.on("end", async () => {
  server.close();
  assert.equal(queue.pending(), 2);
  await queue.flush();
  now += 1001;
  await queue.flush();
  assert.equal(queue.pending(), 0);
  assert.equal(posted.length, 2);
  const image = posted.find(p => p.content.includes("FB-CA06D21110F6"));
  const replay = posted.find(p => p.content.includes("FB-DA06D21110F6"));
  assert.ok(image.content.includes("Replays anzeigen\nКарта"));
  assert.ok(image.content.includes("analysis · v1.1.11 · DE"));
  assert.ok(replay.content.includes("AI Coach rating=missed topics=opening\nZwei Kasernen"));
  assert.ok(replay.content.includes("analysis · v2.0.0 · DE"));
  queue.close();
});
process.stdin.resume();
