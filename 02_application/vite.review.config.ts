import { defineConfig, mergeConfig } from "vite";
import config from "./vite.config.js";

// A separate entry point keeps the synthetic bridge out of the shipped UI.
export default mergeConfig(config, defineConfig({
  plugins: [{
    name: "compose-browser-review",
    apply: "serve",
    transformIndexHtml: {
      order: "pre",
      handler: (html) => html
        .replace("SC2 Assistant</title>", "Compose · Synthetic preview</title>")
        .replace("/src/renderer/app.tsx", "/tests/fixtures/browser-review.ts"),
    },
  }],
}));
