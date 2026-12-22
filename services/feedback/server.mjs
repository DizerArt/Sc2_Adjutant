import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { createApi } from "./http.mjs";
import { openQueue } from "./queue.mjs";
import { webhookEndpoint } from "./report.mjs";

process.umask(0o077);
const path = process.env.FEEDBACK_DB || "/data/feedback.sqlite";

function status() {
  const db = new DatabaseSync(path, { readOnly: true });
  const result = db.prepare(`SELECT count(*) AS pending, min(created) AS oldest,
    max(attempts) AS attempts FROM reports WHERE payload IS NOT NULL`).get();
  db.close();
  if (result.oldest) result.oldest = new Date(result.oldest).toISOString();
  console.log(JSON.stringify(result));
}

function start() {
  const source = process.env.DISCORD_WEBHOOK_FILE || "/run/secrets/discord_webhook";
  const endpoint = webhookEndpoint(readFileSync(source, "utf8").trim());
  const queue = openQueue(path, endpoint);
  const behindProxy = process.env.BEHIND_PROXY === "1";
  const server = createApi(queue, { behindProxy });
  const host = process.env.FEEDBACK_BIND || "127.0.0.1";
  server.listen(8080, host, () => console.log("Feedback service listening on port 8080."));
  let pending = Promise.resolve();
  const timer = setInterval(() => {
    pending = pending.then(queue.flush).catch(() => console.error("Feedback queue unavailable."));
  }, 1000);

  let closing = false;
  function stop() {
    if (closing) return;
    closing = true;
    clearInterval(timer);
    server.close(async () => { await pending; queue.close(); });
  }
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);
}

try {
  if (process.argv.includes("--status")) status();
  else start();
} catch {
  console.error("Cannot start feedback service. Check the webhook file and database permissions.");
  process.exitCode = 1;
}
