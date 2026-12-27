# SC2 Adjutant

SC2 Adjutant is a Windows desktop assistant for StarCraft II players. It detects live ranked 1v1 matches, identifies the opponent, stores local match history, enriches profiles with SC2Pulse data when possible, and helps review opponents through replay synchronization.

## Install SC2 Adjutant 2.0.3 on Windows x64

[Download the Windows installer](https://github.com/DizerArt/Sc2_Adjutant/releases/download/sc2adjutant-v2.0.3/SC2-Adjutant-Compose-2.0.3-x64-setup.exe) · [Release notes and SHA-256](https://github.com/DizerArt/Sc2_Adjutant/releases/tag/sc2adjutant-v2.0.3) · [Инструкция по установке](docs/compose/INSTALLATION.md)

**Already using Compose 2.0.x?** Save your edits and click **Update**. Version 2.0.3 adds local 1v1 mechanics estimates and GPT-6.3 Astra in AI Coach. Your settings, notes and match history stay in the same profile.

For a new installation or a move from Electron, run the EXE and launch **SC2 Adjutant Compose** from the Start menu. It keeps a separate SQLite profile. Windows users get the replay runtime with the installer.

The same installer includes English, Russian and German voices. Replay analysis and local speech work without an API key. To use AI Coach, add your own provider key in **Settings → AI Coach → Connections**. Provider charges may apply.

### Using Compose and running from source

For everyday development, double-click **Start-Compose.cmd** in the repository root. Exit any installed copy from its tray menu first. The launcher uses the normal Compose profile. To test the UI with synthetic data while the installed copy is running, use `.\Start-Compose.cmd test` in PowerShell instead. Both modes use Vite and Tauri without creating an installer.

Drag an edge or corner to resize the window. Double-click the title bar to maximize or restore it. Press **F11** for fullscreen and **Esc** to leave it. The compact card keeps its own control. In a narrow window the navigation moves to the top.

**Settings** contains Player Profile, Diagnostics, Voice Assistant, Analysis and AI Coach. **Opponents → Match history → Show replay** opens Explorer with the matching file selected. The desktop opponent card works independently of the removed OBS integration.

Choose **English**, **Русский** or **Deutsch** in **Settings → Player Profile**. The language of local speech (including Kerstin for German) and AI reviews can be set independently. See [voice setup](02_application/resources/voice-models/README.md).

In an opponent’s race profile, **From replay** suggests tags from a linked 1v1 replay. **Suggest with AI** requests additional suggestions from the tag model selected in AI Coach. Confirm the tags to add. Existing tags are preserved. See [tag evidence and limits](docs/compose/ANALYSIS.md#теги-игрового-стиля).

**Update** checks for [signed Windows x64 Compose releases](docs/compose/RELEASES.md) on GitHub. Installed releases can update and restart on click. Development builds only check availability.

### Review a replay

Use **Analysis → Open replay** to pick a local `.SC2Replay`, or select **Analysis** on a match in history. Explore the top-down map, scrub or play at 1×–16× and select a battle to see losses by side and unit type. The viewer uses local terrain when available. Team colours follow each unit’s silhouette. Zoom in to separate nearby units. Older observations fade and short estimated movements carry an ≈ in the tooltip. The scoreboard tracks cumulative minerals, gas and combined resource losses as you seek. Contacts without recorded losses and the boundaries of battles are estimates.

Turn on **Fog of war** for the combined vision of all players. The switch starts in the center. Click left or right to see that side's estimated vision in scoreboard order. Click the center to combine both sides again. Games with more than two teams use a list. A violet diamond marks a hallucination. These scouts are visible in **Other** and excluded from army and loss counts. Reopen older replays once to refresh these details. The map uses sight ranges and available unit positions. Height, scans and temporary effects can change actual visibility. The timeline and scoreboard still cover the whole match.

While Compose is running on Windows, it detects newly saved replays and refines positions using a separate low-priority SC2 process, one game at a time. This continues during your next match. Only installed builds are used. **Settings → Analysis** turns this off and shows the size of the position and coach caches. Clear either or both after confirmation. Replays, notes, match history and the API key are preserved.

For older games use **Refine positions**. Keep reviewing while the job runs or cancel it. The next time you open the same replay the coordinates load automatically. If a matching build is missing, the map continues to use the replay file. No video is produced.

The basic map and timeline work offline. You can [import unit portraits from a local game installation](docs/compose/DEVELOPMENT.md#локальные-иконки-starcraft-ii).

Under **Settings → AI Coach → Connections**, save a key for OpenAI, Claude (Anthropic), Gemini, Kimi (international), Qwen (Alibaba Cloud Singapore) or OpenRouter. One [OpenRouter key](https://openrouter.ai/docs/api/reference/authentication) covers all models marked **OR**. Refresh the catalog to find additional models and view their base rates when available. Choose a default review model, an optional separate model for tags and the review language. **Check connection** queries service metadata without sending a replay. On OpenRouter it also shows key-wide spending, including other apps.

**Settings → AI Coach → API usage & cost** tracks local reviews and tag suggestions by time period, service and model. The ledger imports earlier reviews still on disk and survives clearing the review cache. OpenRouter reports the charge when available. Direct API estimates use standard paid rates. A dash indicates missing data.

Choose a player under **Analysis → AI Coach**. Open **Preview match data** to compare timings and inspect the match summary locally without a key. Select **Review with AI** for advice. Only a manual review or tag request sends a task-specific summary to the chosen service. OpenRouter forwards the summary to a model provider. The coach explains both openings and gives you one drill for the next game. Click the time beside a decision to revisit it on the map. **Macro review** highlights what to work on first, with separate assessments of workers, army production, expansions, supply and spending. The coach considers time spent at 200 supply and recovery after trades. A loss can include ways to hold or take a calculated risk. Expand the build and playing level sections for extra detail. In 1v1, the preview shows early builds, a key opening trade and sustained gaps in supply, active force value and economy. For two-team games with refined positions, the summary includes estimated scouting windows and movement near fights. The coach proposes build-order changes for the selected player’s likely plan. In supported 1v1 games, open **Mechanics MMR** for a local estimate based on each player’s race and actions through 4:00. It works without an API key. The coach reviews the entire match, independently of this rating. Team ratings still use the coach. You can choose GPT-6.3 Astra through OpenAI or OpenRouter. Use **Compare with replay MMR** for a local cross-check when the replay contains ratings. The model receives neither raw coordinates nor recorded MMR. Switch models to compare token usage and estimated costs. Reopening a saved result is local. API charges may apply. Windows DPAPI encrypts each service key for the current Windows user. Compose ignores `OPENAI_API_KEY`. See the [replay guide](docs/compose/ANALYSIS.md) for storage details and limitations.

To run from this branch's source, use Node.js **26.15.1**, Rust **1.99.1**, MSVC x64, the Windows SDK and WebView2. Start in the repository root.

```powershell
cd 02_application
npm ci
npm run dev:compose
```

Run `npm ci` once on a fresh checkout. The launcher also recognizes the local Node.js 26.15.1 toolchain under `.compose-tools`. See the [development guide](docs/compose/DEVELOPMENT.md) for tests and builds without packaging. The [installation guide](docs/compose/INSTALLATION.md) covers release installers, which stay outside Git.

The [earlier Electron edition](https://github.com/DizerArt/Sc2_Adjutant/releases/tag/1.1.11%2BvoiceEN%2BsileroRU) is archived. Both development and release builds in this branch use Compose.

## Data Accuracy

During a live match the opponent card and voice count earlier meetings only. After the game, Adjutant can use the replay's region, realm and profile ID to reconcile renamed opponents and distinguish different profiles with the same BattleTag. It checks recording and game identifiers before consolidating duplicate recordings. Two different games against the same player still count twice.

SC2 Adjutant enriches opponent profiles with data from SC2Pulse and local replay analysis. MMR and league are selected for the observed race when that data is available.

`Total games` is an estimate from SC2Pulse ladder/profile aggregates, not the exact `Total Career Games` value shown inside the Blizzard client. For some accounts it can be significantly lower, sometimes by roughly half. Treat it as contextual scouting data rather than an authoritative career total.

## Local Data

SC2 Adjutant stores runtime data locally on your machine. This includes known opponents, match history, replay sync results, favorites, notes, and settings.

You can open the local storage location from the app settings.

## Support and Bug Reports

Use **Analysis → AI Coach → Rate this review** to comment on a specific response. If the coach misjudged your game, please attach the replay and describe your strategy and what you intended to achieve. The form shows the model and review version. You can preview the text, add the current game time and choose to share the selected player's estimated MMR minus their recorded MMR, rounded to the nearest 100. Both options start unchecked.

Choose **one** attachment. For screenshots, select a file or press **Ctrl+V**, then click the preview. For replays, choose a `.SC2Replay` up to 1 MiB. The review form checks that the file matches the reviewed game. A replay requires a comment and separate consent. The original file can contain player names, account IDs, chat and exact MMR regardless of the rounded MMR option. The app never sends the replay file to an AI service.

In Compose, open **Feedback** in the title bar to send a bug report, idea or other comment. With direct delivery enabled, the developer receives the message, category, app version, interface language, current tab and any contact or attachment you add through a private Discord channel. The confirmation number means the server saved the report for delivery.

If direct delivery is unavailable in your build, use **Copy report** and send it manually in the [support Discord](https://discord.gg/xrY5E3VmCY). Paste the text first, then use **Copy image** to paste your screenshot separately. Keep replay files, personal details and keys out of public channels. Maintainers can follow the [feedback server setup](services/feedback/README.md).

## Notes

This project is not affiliated with Blizzard Entertainment. StarCraft II and related names belong to their respective owners.
