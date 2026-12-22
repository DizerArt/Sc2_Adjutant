import { installBridge } from "../../src/renderer/platform/tauri-bridge.js";
import { previewBridge } from "./preview-bridge.js";

installBridge(window, previewBridge());
void import("../../src/renderer/app.js");
