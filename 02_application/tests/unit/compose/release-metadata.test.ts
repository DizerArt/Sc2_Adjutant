import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { expect, it } from "vitest";

const root = new URL("../../../", import.meta.url);
const read = (file: string) => readFileSync(new URL(file, root), "utf8");
const npm = JSON.parse(read("package-lock.json"));

it("keeps the UI, updater and package metadata on one release version", () => {
  const version = JSON.parse(read("src-tauri/tauri.conf.json")).version;
  expect(version).toMatch(/^\d+\.\d+\.\d+$/);
  expect(JSON.parse(read("package.json")).version).toBe(version);
  expect(npm.version).toBe(version);
  expect(npm.packages[""].version).toBe(version);
  expect(/^version = "([^"]+)"\r?$/m.exec(read("src-tauri/Cargo.toml"))?.[1]).toBe(version);
  expect(/^name = "sc2-adjutant-compose"\r?\nversion = "([^"]+)"/m.exec(read("src-tauri/Cargo.lock"))?.[1]).toBe(version);
});

it("uses the reviewed Node runtime and its matching license in the Windows build", () => {
  const runtime = JSON.parse(read("resources/compose-runtime.lock.json"));
  const version = runtime.nodeVersion;
  expect(version).toMatch(/^v\d+\.\d+\.\d+$/);
  const [major, minor, patch] = version.slice(1).split(".").map(Number);
  // CVE-2026-143945 affects the JSON parser used to read replay metadata.
  if (major === 26) expect(minor > 15 || (minor === 15 && patch >= 1)).toBe(true);
  expect(read("../Start-Compose.cmd")).toContain(`node-${version}-win-x64`);
  expect(runtime.licenseSource).toBe(`https://raw.githubusercontent.com/nodejs/node/${version}/LICENSE`);
  expect(createHash("sha256").update(read("resources/compose-node-LICENSE.txt")).digest("hex")).toBe(runtime.licenseSha256);
});

it("keeps the retired Electron toolchain out of the installation graph", () => {
  const packages = Object.keys(npm.packages).map(key => key.split("node_modules/").at(-1));
  expect(packages).not.toContain("electron");
  expect(packages).not.toContain("electron-builder");
});
