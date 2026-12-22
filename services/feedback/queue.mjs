import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { replayBytes, webhookBody } from "./report.mjs";
import { normalizeScreenshot } from "./screenshot.mjs";

const day = 86400_000;
const retention = 7 * day;

export function openQueue(path, endpoint, { clock = Date.now, deliver = fetch } = {}) {
  const db = new DatabaseSync(path);
  db.exec(`
    PRAGMA busy_timeout = 3000;
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = FULL;
    PRAGMA secure_delete = ON;
    CREATE TABLE IF NOT EXISTS reports (
      id TEXT PRIMARY KEY, digest TEXT NOT NULL, created INTEGER NOT NULL,
      payload TEXT, screenshot BLOB, replay BLOB, attempts INTEGER NOT NULL DEFAULT 0, retry_at INTEGER NOT NULL DEFAULT 0
    ) STRICT;
    CREATE INDEX IF NOT EXISTS waiting ON reports(retry_at, created) WHERE payload IS NOT NULL;
    CREATE INDEX IF NOT EXISTS expiry ON reports(created);
  `);
  // Keep the existing outbox, including pending JPEGs and retry counters.
  if (!db.prepare("PRAGMA table_info(reports)").all().some(col => col.name === "replay")) {
    db.exec("ALTER TABLE reports ADD COLUMN replay BLOB");
  }
  const existing = db.prepare("SELECT digest FROM reports WHERE id = ?");
  const insert = db.prepare("INSERT INTO reports (id, digest, created, payload, screenshot, replay) VALUES (?, ?, ?, ?, ?, ?)");
  const next = db.prepare("SELECT * FROM reports WHERE payload IS NOT NULL AND retry_at <= ? ORDER BY retry_at, created LIMIT 1");
  const sent = db.prepare("UPDATE reports SET payload = NULL, screenshot = NULL, replay = NULL WHERE id = ?");
  const postpone = db.prepare("UPDATE reports SET attempts = attempts + 1, retry_at = ? WHERE id = ?");
  const expire = db.prepare("DELETE FROM reports WHERE created <= ?");
  const count = db.prepare("SELECT COUNT(*) AS pending FROM reports WHERE payload IS NOT NULL");
  const attached = db.prepare("SELECT COUNT(*) AS total FROM reports WHERE screenshot IS NOT NULL OR replay IS NOT NULL");
  let nextPurge = 0;
  let nextRequest = db.prepare("SELECT COALESCE(MAX(retry_at), 0) AS until FROM reports WHERE payload IS NOT NULL").get().until;
  let sending = false;

  function purge(now) {
    if (now < nextPurge) return;
    expire.run(now - retention);
    nextPurge = now + 60_000;
  }

  // Serialize the bounded set of in-flight requests so two retries cannot both reserve
  // a slot while decoding the same image. Never run multiple image decoders at once.
  let writing = Promise.resolve();
  function accept(report, withinQuota) {
    const saved = writing.then(() => save(report, withinQuota));
    writing = saved.catch(() => {});
    return saved;
  }

  async function save(report, withinQuota) {
    const now = clock();
    purge(now);
    const json = JSON.stringify(report);
    const digest = createHash("sha256").update(json).digest("hex");
    const previous = existing.get(report.requestId);
    if (previous) return previous.digest === digest ? 202 : 409;
    const { screenshot, replay, ...text } = report;
    if ((screenshot !== undefined || replay !== undefined) && attached.get().total >= 64) return 429;
    if (!withinQuota() || count.get().pending >= 2000) return 429;
    let image = null;
    if (screenshot !== undefined) {
      image = await normalizeScreenshot(screenshot);
      if (!image) return 422;
    }
    const file = replay !== undefined ? replayBytes(replay.data) : null;
    if (replay !== undefined && (!file || replay.consent !== true || image)) return 422;
    insert.run(report.requestId, digest, now, JSON.stringify(text), image, file);
    return 202;
  }

  async function flush() {
    const now = clock();
    if (sending || now < nextRequest) return;
    purge(now);
    const row = next.get(now);
    if (!row) return;
    sending = true;
    try {
      let status = 0;
      let delay = Math.min(3600, 5 * 2 ** Math.min(row.attempts, 10));
      try {
        const response = await deliver(endpoint, {
          method: "POST",
          ...webhookBody(JSON.parse(row.payload), row.created, row.screenshot, row.replay),
          redirect: "error", signal: AbortSignal.timeout(10_000),
        });
        status = response.status;
        if (status === 429) {
          const value = Number(response.headers.get("retry-after"));
          if (Number.isFinite(value)) delay = Math.max(delay, value);
        }
        await response.body?.cancel();
      } catch {
        // Do not log exception details: they may contain the secret URL.
      }
      if (status === 200) {
        sent.run(row.id);
        nextRequest = clock() + 1000;
      } else {
        if ([401, 403, 404].includes(status)) delay = Math.max(delay, 600);
        nextRequest = clock() + Math.ceil(delay * 1000);
        postpone.run(nextRequest, row.id);
        console.warn("Feedback delivery deferred. Status %d, retry in %d s.", status, Math.ceil(delay));
      }
    } finally {
      sending = false;
    }
  }

  return { accept, flush, pending: () => count.get().pending, close: () => db.close() };
}
