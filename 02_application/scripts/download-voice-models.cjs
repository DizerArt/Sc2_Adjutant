#!/usr/bin/env node
// Developer/build-time preparation only. Tauri never fetches voices at runtime.
"use strict";
const fs = require("node:fs");
const path = require("node:path");
const { createHash, randomUUID } = require("node:crypto");

const rhasspy = "https://huggingface.co/rhasspy/piper-voices/resolve/496a42ec36e99a5b544de784a102fbbb35b9967d";
const diffusion = "https://huggingface.co/diffusionstudio/piper-voices/resolve/840e38a7e26d813bd6221b78cfbaefa3585b3f71";
const models = [
  {
    id: "de_DE-kerstin-medium",
    url: rhasspy + "/de/de_DE/kerstin/medium/de_DE-kerstin-medium.onnx",
    hash: "c56d70475fb99248a20e60dafbcd107475e60d7e01deec18ba65201d288d015d",
    configHash: "cf620f4fa16400f7e49d16b08fda3979d50f12d245870c0657e3b2e7ebf05081"
  },
  {
    id: "en_US-amy-medium",
    url: diffusion + "/en/en_US/amy/medium/en_US-amy-medium.onnx",
    hash: "b3a6e47b57b8c7fbe6a0ce2518161a50f59a9cdd8a50835c02cb02bdd6206c18",
    configHash: "95a23eb4d42909d38df73bb9ac7f45f597dbfcde2d1bf9526fdeaf5466977d77"
  },
  {
    id: "ru_RU-natasha-medium",
    url: rhasspy + "/ru/ru_RU/natasha/medium/ru_RU-natasha-medium.onnx",
    hash: "e8b6fda373e043e0e45d806c92eb782aec3b92e7c04633f44eecde6cd9538b7e",
    configHash: "f3d579337ceba34873c7ef473c522eb83d00587e09863b7991afdc886846e64c"
  },
  {
    id: "ru_RU-irina-medium",
    optional: true,
    url: diffusion + "/ru/ru_RU/irina/medium/ru_RU-irina-medium.onnx",
    hash: "8ff38212d23da300bbe3705c645e6e5b9475f0bfde01558eb17813e22acaaaaa",
    configHash: "c2ec28bb38e2b59e93b959b3e40348c1afebbd272f30fed5d41205d08e98a9d7"
  },
  {
    id: "en_US-glados",
    optional: true,
    url: "https://github.com/dnhkng/GLaDOS/releases/download/0.1/glados.onnx",
    config: "https://raw.githubusercontent.com/dnhkng/GLaDOS/main/models/TTS/glados.json",
    hash: "17ea16dd18e1bac343090b8589042b4052f1e5456d42cad8842a4f110de25095",
    configHash: "01f5e602e1ec04daec6d54960e4d641b5de305f39186e40bf9b4a47bd757a489"
  }
];

const target = path.resolve(__dirname, "..", "resources", "voice-models");
const offline = process.argv.includes("--check");
const all = process.argv.includes("--all");

async function ensure(name, url, expected) {
  const file = path.join(target, name);
  const local = fs.existsSync(file);
  if (!local && offline) throw Error("Missing " + name + ". Run npm run voice:download:all.");
  const hash = createHash("sha256");
  if (local) {
    for await (const chunk of fs.createReadStream(file)) hash.update(chunk);
    if (hash.digest("hex") !== expected) throw Error(name + " failed verification. Existing file left untouched.");
    console.log("Verified " + name);
    return;
  }
  console.log("Downloading " + name);
  const response = await fetch(url, { signal: AbortSignal.timeout(240000) });
  if (!response.ok || !response.body) throw Error(name + " HTTP " + response.status);
  const limit = name.endsWith(".json") ? 1048576 : 70000000;
  const temp = file + "." + randomUUID() + ".partial";
  const handle = await fs.promises.open(temp, "wx");
  try {
    try {
      let size = 0;
      for await (const chunk of response.body) {
        size += chunk.length;
        if (size > limit) throw Error(name + " exceeds the size limit.");
        hash.update(chunk);
        await handle.writeFile(chunk);
      }
    } finally {
      await handle.close();
    }
    if (hash.digest("hex") !== expected) throw Error("Downloaded " + name + " failed verification.");
    await fs.promises.copyFile(temp, file, fs.constants.COPYFILE_EXCL);
  } finally {
    await fs.promises.unlink(temp);
  }
  console.log("Verified and saved " + name);
}

async function prepare() {
  if (!offline) fs.mkdirSync(target, { recursive: true });
  for (const model of models) {
    if (model.optional && !all) continue;
    await ensure(model.id + ".onnx.json", model.config ?? model.url + ".json", model.configHash);
    await ensure(model.id + ".onnx", model.url, model.hash);
  }
}
prepare().catch(error => {
  console.error("Could not prepare local voices:", error.message);
  process.exitCode = 1;
});
