import { resolve } from "node:path";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

export default defineConfig({
  clearScreen: false,
  plugins: [react()],
  root: ".",
  base: "./",
  // The speech worker loads on first use. Discover its imports before Vite
  // serves the UI so the first announcement doesn't trigger a page reload.
  optimizeDeps: {
    include: ["@diffusionstudio/piper-wasm/build/piper_phonemize.js", "onnxruntime-web/wasm"]
  },
  build: {
    outDir: "dist-renderer",
    emptyOutDir: true,
    rollupOptions: {
      input: {
        main: resolve(__dirname, "index.html"),
        overlay: resolve(__dirname, "overlay.html")
      }
    }
  },
  server: {
    host: "127.0.0.1",
    port: 5173,
    strictPort: true,
    watch: {
      // Tauri owns Rust watching; Cargo outputs can be locked while linking on Windows.
      ignored: ["**/src-tauri/**", "**/resources/**", "**/release/**", "**/.compose-test-data/**"]
    }
  }
});
