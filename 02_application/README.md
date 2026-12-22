# SC2 Adjutant Compose

This directory contains the Windows x64 desktop client. Tauri hosts the React interface. Rust manages SQLite, live monitoring, background jobs, provider connections and signed updates. The separate Node.js worker reads local replays.

## Develop on Windows

Install the tools in the [development guide](../docs/compose/DEVELOPMENT.md). Use Node.js **26.15.1** for this release. The worker build checks the runtime version and the SHA-256 of its license against `resources/compose-runtime.lock.json`.

Run these commands from `02_application` with the pinned Node.js on PATH.

```powershell
npm ci
npm run voice:download:all
npm run dev
```

You can also launch from the repository root with `Start-Compose.cmd`. Use `Start-Compose.cmd test` for an isolated profile with synthetic data. The separate [feedback service](../services/feedback/README.md) runs on its own host.

## Build and verify

| Command | Purpose |
| --- | --- |
| `npm run dev` | Start Vite on loopback and open the Compose window |
| `npm run build` | Build the Windows application without creating an installer |
| `npm run typecheck` and `npm test` | Check TypeScript and run the test suites |
| `npm run test:compose` | Run the Rust core tests |
| `npm run build:compose-resources` | Build the replay worker and web assets |
| `npm run smoke:compat` | Test the packaged worker with synthetic matches |
| `npm run voice:check` | Verify the local voice files |
| `npm audit` and `npm audit signatures` | Check dependency advisories and registry signatures |

Follow the [release checklist](../docs/compose/RELEASES.md) for a signed NSIS installer. The [installation guide](../docs/compose/INSTALLATION.md) covers upgrades and profile locations. The previous Electron edition is archived in Git history.

## Runtime boundaries

- `src/renderer` holds the React UI, voice worker and desktop bridge.
- `src-tauri/src` owns the Windows shell, SQLite store, local profile, SC2 integration and update checks.
- `src/compose-compat/worker.ts` accepts a bounded local request. Rust starts the bundled runtime and reads one JSON response. A fresh process handles each request.
- `src/application`, `src/domain` and `src/infrastructure` contain shared TypeScript logic, codecs and adapters. Tests cover compatibility with earlier replay and storage formats.
- `resources/voice-models` and `resources/voice-wasm` provide [offline speech](resources/voice-models/README.md). The app exposes those resources through its voice protocol.

See [replay analysis](../docs/compose/ANALYSIS.md) for the difference between tracker data and in-game position refinement.

## Future Replay Suspicion Review

Replay suspicion analysis is currently disabled. The previous score-based panel was too noisy and should not ship as an automatic maphack detector.

Future work should be a manual-review aid instead of a verdict system. It should show concrete replay timestamps and explain why each moment is worth checking:

- camera or command movement toward hidden army, tech, or drop paths;
- no friendly unit nearby and no recent scouting memory;
- no scan, observer, overlord, creep, sensor tower, or recent army contact explaining the information;
- repeated suspicious moments across a match, shown as evidence rather than a standalone score.

See the repository `TODO.md` for the parked design notes and re-enable criteria.
