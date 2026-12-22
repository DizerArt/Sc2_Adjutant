import { createServer } from "node:http";
import { isIP } from "node:net";
import { parseReport } from "./report.mjs";

const maxBody = 1536 * 1024;
const minute = 60_000;

function respond(res, status, result = {}, retry = 0) {
  res.statusCode = status;
  res.setHeader("Content-Type", "application/json");
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("X-Content-Type-Options", "nosniff");
  if (retry) res.setHeader("Retry-After", String(retry));
  res.end(JSON.stringify(result));
}

// Fixed windows, bounded memory. Keep addresses only in memory and group IPv6 clients by /64.
function rate(max, period, clock) {
  const limits = new Map();
  let nextReset = 0;
  return key => {
    const now = clock();
    if (now >= nextReset) {
      nextReset = now + period;
      limits.clear();
    }
    const used = limits.get(key) || 0;
    if (used >= max || (!used && limits.size >= 4096)) return false;
    limits.set(key, used + 1);
    return true;
  };
}

function clientKey(req, behindProxy) {
  // Caddy overwrites this header. Never accept it on a directly exposed listener.
  const ip = behindProxy ? req.headers["x-real-ip"] : req.socket.remoteAddress;
  if (isIP(ip) === 4) return ip;
  if (isIP(ip) !== 6) return;
  const [left, right] = ip.split("::");
  const prefix = left ? left.split(":") : [];
  const suffix = right ? right.split(":") : [];
  return [...prefix, ...Array(Math.max(0, 8 - prefix.length - suffix.length)).fill("0"), ...suffix]
    .slice(0, 4).map(n => parseInt(n, 16).toString(16)).join(":");
}

async function readReport(req) {
  const input = [];
  let size = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > maxBody) return { status: 413 };
    input.push(chunk);
  }
  try {
    const report = parseReport(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(input))));
    return report ? { report } : { status: 400 };
  } catch {
    return { status: 400 };
  }
}

export function createApi(queue, { behindProxy = false, clock = Date.now } = {}) {
  const attempts = rate(30, minute, clock);
  const clients = rate(5, 10 * minute, clock);
  const total = rate(60, minute, clock);
  const uploads = rate(90, minute, clock);
  let reading = 0;
  const server = createServer({ maxHeaderSize: 4096, requestTimeout: 15_000, headersTimeout: 10_000 }, async (req, res) => {
    let counted = false;
    try {
      if (req.url === "/healthz" && req.method === "GET") {
        queue.pending();
        res.setHeader("X-Adjutant-Replay", "1");
        return respond(res, 200, { ok: true });
      }
      if (req.url !== "/v1/feedback") return respond(res, 404);
      if (req.method !== "POST") return respond(res, 405);
      const client = clientKey(req, behindProxy);
      if (!client || req.headers.origin) return respond(res, 403);
      if (!attempts(client)) return respond(res, 429, {}, 60);
      if (req.headers["content-encoding"] ||
          !/^application\/json(?:\s*;\s*charset=utf-8)?$/i.test(req.headers["content-type"] || "")) return respond(res, 415);
      if (Number(req.headers["content-length"]) > maxBody) return respond(res, 413);
      if (reading >= 6) return respond(res, 429, {}, 30);
      if ((!req.headers["content-length"] || Number(req.headers["content-length"]) > 16_384) && !uploads("large")) return respond(res, 429, {}, 60);
      reading++;
      counted = true;
      const { report, status } = await readReport(req);
      if (status) return respond(res, status);
      const code = await queue.accept(report, () => clients(client) && total("all"));
      return code === 202 ? respond(res, 202, { id: report.requestId }) : respond(res, code, {}, code === 429 ? 600 : 0);
    } catch {
      return respond(res, 503);
    } finally {
      if (counted) reading--;
      if (!req.destroyed) req.resume();
    }
  });
  server.maxConnections = 128;
  server.keepAliveTimeout = 5000;
  return server;
}
