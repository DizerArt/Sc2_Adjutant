import { createHash } from "node:crypto";
import { readFileSync, mkdirSync, existsSync, renameSync, writeFileSync } from "node:fs";
import { resolve, join } from "node:path";
import sc2Reader from "@replaysremastered/sc2readerjs";
import { gzipSync } from "node:zlib";
import { evidence, type Facts } from "./extract.js";
import { readPostmatchFacts } from "../../src/compose-compat/postmatch-facts.js";

const [folder, part="0", count="1", max="1000000"] = process.argv.slice(2);
if (!folder || ![part, count, max].every(v => /^\d+$/.test(v)) || +part >= +count) {
  throw Error("Usage: parse.ts <lab-folder> [zero-based part] [part count] [limit]");
}
const root=resolve(folder);
const cache = join(root, "parsed-v3");
mkdirSync(cache,{recursive:true});
const rows = readFileSync(join(root, "manifest.jsonl"), "utf8").trim().split(/\r?\n/);
let accepted=0, checked=0;
const rejected: Record<string, number> = {};
for (const row of rows) {
  const key: string = JSON.parse(row).sha256;
  if (!/^[a-f0-9]{64}$/.test(key)) throw Error("Invalid manifest hash");
  if (parseInt(key.slice(0,8),16) % +count !== +part) continue;
  const output = join(cache, key + ".json.gz");
  if (existsSync(output)) continue;
  const path = join(root,"replays",key+".SC2Replay");
  if (createHash("sha256").update(readFileSync(path)).digest("hex") !== key) throw Error("Digest mismatch");
  let report;
  try {
    const summary = await sc2Reader.loadReplaySummary(path);
    const facts = await readPostmatchFacts(path) as unknown as Facts;
    report = evidence(facts, summary);
  } catch (error) {
    const detail = error instanceof Error ? error.message.replaceAll(path, "<replay>").slice(0,100) : "Error";
    report = {reason:"parser", detail};
  }
  if ("reason" in report) rejected[report.reason] = (rejected[report.reason] ?? 0) + 1;
  else accepted++;
  const temp = output + "." + process.pid + ".partial";
  writeFileSync(temp, gzipSync(JSON.stringify({sha256:key,...report}), {level:2}), {flag:"wx"});
  renameSync(temp, output);
  if (++checked % 200 === 0) console.log({part, checked, accepted, rejected});
  if (checked >= +max) break;
}
console.log(JSON.stringify({part, checked, accepted, rejected}));
