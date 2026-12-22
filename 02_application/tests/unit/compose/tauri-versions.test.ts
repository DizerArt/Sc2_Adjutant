import { readFileSync } from "node:fs";
import { expect, it } from "vitest";

it("keeps the locked Tauri runtime and frontend API on the same major and minor", () => {
  const root = new URL("../../../", import.meta.url);
  const cargo = readFileSync(new URL("src-tauri/Cargo.lock", root), "utf8");
  const npm = JSON.parse(readFileSync(new URL("package-lock.json", root), "utf8"));
  const runtime = /^name = "tauri"\r?\nversion = "(\d+\.\d+)\./m.exec(cargo);
  expect(runtime, "tauri must be present in Cargo.lock").not.toBeNull();
  const api: string = npm.packages["node_modules/@tauri-apps/api"].version;
  expect(api.split(".").slice(0, 2).join(".")).toBe(runtime?.[1]);
});
