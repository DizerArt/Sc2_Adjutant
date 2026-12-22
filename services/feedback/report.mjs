// Public wire format shared with 02_application/src-tauri/src/feedback.rs.
const sections = new Set(["match", "opponents", "maps", "analysis", "notes", "settings", "info"]);
const categories = { bug: "Bug", idea: "Idea", other: "Other" };
const fields = ["requestId", "category", "section", "language", "version", "message", "contact"];
const secret = /(?:\bsk-[a-z\d_-]{12,}|\bAIza[\w-]{20,}|\bgh[pousr]_[\w-]{20,}|\bgithub_pat_[\w-]{20,}|\bBearer\s+\S{12,}|discord(?:app)?\.com\/api\/(?:v\d+\/)?webhooks\/)/i;
const unsafeText = /[\x00-\x08\x0b-\x1f\x7f-\x9f\u2028-\u202e\u2066-\u2069]/;

export function parseReport(data) {
  if (!data || typeof data !== "object") return;
  const hasImage = Object.hasOwn(data, "screenshot");
  const hasReplay = Object.hasOwn(data, "replay");
  if ((hasImage && hasReplay) || (hasImage && typeof data.screenshot !== "string") ||
      (hasReplay && (data.replay?.consent !== true || typeof data.replay.data !== "string" ||
        Object.keys(data.replay).length !== 2)) ||
      Object.keys(data).length !== fields.length + (hasImage || hasReplay ? 1 : 0) ||
      fields.some(key => !Object.hasOwn(data, key) || typeof data[key] !== "string" || !data[key].isWellFormed())) return;
  const { requestId, category, section, language, version } = data;
  const message = data.message.trim().replaceAll("\r\n", "\n");
  const contact = data.contact.trim();
  if (!/^[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/.test(requestId) ||
      !Object.hasOwn(categories, category) || !sections.has(section) ||
      !["en", "ru", "de"].includes(language) || version.length > 40 ||
      !/^\d{1,6}\.\d{1,6}\.\d{1,6}(?:-[a-zA-Z0-9.-]+)?(?:\+[a-zA-Z0-9.-]+)?$/.test(version) ||
      message.length < 3 || message.length > 1200 || contact.length > 100 ||
      unsafeText.test(message) || unsafeText.test(contact) || /[\t\n]/.test(contact) ||
      secret.test(message) || secret.test(contact)) return;
  const report = { requestId, category, section, language, version, message, contact };
  if (hasReplay) return { ...report, replay: { consent: true, data: data.replay.data } };
  return hasImage ? { ...report, screenshot: data.screenshot } : report;
}

// Inspect the outer SC2 user-data block and MPQ table bounds only. No
// archive extraction, game execution, or file names supplied by a client.
export function replayBytes(encoded) {
  const limit = 1024 * 1024;
  if (typeof encoded !== "string" || encoded.length > Math.ceil(limit / 3) * 4) return;
  const data = Buffer.from(encoded, "base64");
  if (data.length < 64 || data.length > limit || data.toString("base64") !== encoded ||
      data.readUInt32LE(0) !== 0x1b51504d) return;
  const block = data.readUInt32LE(4), offset = data.readUInt32LE(8), used = data.readUInt32LE(12);
  if (used < 19 || used > block || block > offset || offset < 16 + used ||
      offset + 32 > data.length || !data.subarray(16, 16 + Math.min(128, used)).includes("StarCraft II replay") ||
      data.readUInt32LE(offset) !== 0x1a51504d) return;
  const head = data.readUInt32LE(offset + 4), size = data.readUInt32LE(offset + 8);
  if (size !== data.length - offset || head < 32 || head > size) return;
  const hashes = data.readUInt32LE(offset + 16), blocks = data.readUInt32LE(offset + 20);
  const hashCount = data.readUInt32LE(offset + 24), blockCount = data.readUInt32LE(offset + 28);
  if (!hashCount || !blockCount || hashes < head || blocks < head ||
      hashes + 16 * hashCount > size || blocks + 16 * blockCount > size ||
      (hashes < blocks + 16 * blockCount && blocks < hashes + 16 * hashCount)) return;
  return data;
}

function receipt(id) {
  return "FB-" + id.replaceAll("-", "").slice(0, 12).toUpperCase();
}

export function webhookEndpoint(value) {
  if (!/^https:\/\/discord\.com\/api\/webhooks\/\d{10,22}\/[\w.-]{20,}$/.test(value)) {
    throw new Error("Invalid Discord webhook configuration");
  }
  return value + "?wait=true";
}

const fence = String.fromCharCode(96).repeat(3);
function literal(text) {
  // Neutralize Markdown, URL previews and fake headings. Preserve ordinary email addresses.
  return fence + "\n" + text.replaceAll(String.fromCharCode(96), "´") + "\n" + fence;
}

export function discordMessage(report, created) {
  const { requestId, category, section, language, version, message, contact } = report;
  const lines = [
    "**SC2 Adjutant · " + categories[category] + " · " + receipt(requestId) + "**",
    section + " · v" + version + " · " + language.toUpperCase() + " · <t:" + Math.floor(created / 1000) + ":f>",
    literal(message),
  ];
  if (contact) lines.push("Contact", literal(contact));
  return { content: lines.join("\n"), allowed_mentions: { parse: [] }, flags: 4 };
}

export function webhookBody(report, created, screenshot, replay) {
  const message = discordMessage(report, created);
  if (!screenshot && !replay) return { headers: { "content-type": "application/json" }, body: JSON.stringify(message) };
  const filename = replay ? receipt(report.requestId) + ".SC2Replay" : "screenshot.jpg";
  const type = replay ? "application/octet-stream" : "image/jpeg";
  const body = new FormData();
  message.attachments = [{ id: 0, filename }];
  body.append("payload_json", JSON.stringify(message));
  body.append("files[0]", new Blob([replay ?? screenshot], { type }), filename);
  return { body }; // fetch generates the multipart boundary.
}
