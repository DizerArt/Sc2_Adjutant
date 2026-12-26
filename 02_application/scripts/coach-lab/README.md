# Replay coach research

This directory contains an offline library builder, a browser for the resulting collection, and a small evaluation harness. The desktop app reads only the aggregate checkpoint ranges in `src-tauri/skills/sc2-replay-coach/tournaments.json`. Its updater and installers do not need the database or any of the recordings.

## Data boundary

* [Spawning Tool replay packs](https://lotv.spawningtool.com/replaypacks/), [SC2ReSet](https://zenodo.org/records/14963356), [WCS 2018 Global Finals](https://bnetcmsus-a.akamaihd.net/cms/gallery/bd/BDSWARJ0UNJ61541302045188.zip) and individual tournament sources are listed in [sources.json](sources.json). The list records the inputs examined. The final database contains only the accepted subset. A package can contribute zero games.
* [Written build orders](https://lotv.spawningtool.com/build/) come from public build pages. Only structured steps, titles, classification and provenance are kept. This index covers the visible listings at collection time. An author's patch group can span different balance updates. A first listed supply of 12 or more is compatible with a twelve-worker opening but cannot prove it. Written entries have their own tables, filters and links. They never enter replay benchmarks or rating tests.
* For replay data, require a two-human 1v1 after LotV launch, opposing teams, known opposing results, one main and exactly **12 different completed workers of the correct race per player at tick zero**. Reject 5.0.16 even if a custom lobby starts with twelve workers. The [5.0.16 notes](https://news.blizzard.com/en-us/article/24259080/starcraft-ii-5-0-16-patch-notes) and [5.0.17 notes](https://news.blizzard.com/ru-ru/article/24309308/obnovlenie-5-0-17-dlya-starcraft-ii) explain the change of starting economy. Exclude unverified sides, unsupported rosters and errors. Keep the exclusion counts with the database.
* Byte-identical recordings share a SHA‑256. Repeated recordings with the same decoded game ID contribute a single game. Preserve all original source references. An in-game handle supported by the event path is marked `event-path`. Handle-only matches are searchable evidence with lower confidence. Unresolved barcodes do not receive a pro identity. Event labels can be wrong or refer to alternate races.
* Keep the archives, databases and derived viewer **local**. Check the original sources and applicable terms before redistributing any content. Never mix private feedback files or a ladder account archive into the tournament staging folder.

## Build from a local checkout

Run in `02_application` after installing the project's JavaScript dependencies. Use the project's Node with tsx and Python 3.11 or later. No StarCraft II process, API key or external Python package is required. Paths in the commands below are working directories that are ignored by Git.

```powershell
$packs = "../.compose-tools/coach-packs"
$stage = "../.compose-tools/coach-staging"
$library = "../local-data/coach-research"
python -I -X utf8 scripts/coach-lab/stage.py $packs $stage
node --import tsx scripts/coach-lab/parse.ts $stage
python -I -X utf8 scripts/coach-lab/guides.py $stage
python -I -X utf8 scripts/coach-lab/database.py $library --staging $stage
python -I -X utf8 scripts/coach-lab/report.py $library --staging $stage
```

1. Populate `$packs` with public ZIPs you have permission to use. For folders and single matches, ZIP the public SC2Replay files while retaining the event paths. The catalog matches those sets by the SHA‑256 of their sorted, concatenated lowercase replay digests. Normal ZIPs use their archive hash. A new pack needs a same-stem JSON sidecar with `event`, `url` (public HTTPS) and `sha256` (lowercase ZIP digest). Optional `members` maps member names to individual source URLs. Do not put private links or credentials in the catalog.
2. Staging reads bounded ZIP entries as data and stores MPQ bytes under hash-derived filenames. Retain the supplied SC2ReSet mapping when available. `parse.ts` caches per-file results, including the reason for a rejection. For parallel execution use distinct parts from zero to N−1, for example four separate runs with `$stage 0 4` through `$stage 3 4`. Wait for all parts before building. Use a fresh staging directory or bump the parse cache version when extraction changes.
3. The guides command is optional and is the only one here that browses the web. It checks robots rules, spaces requests, resumes interrupted downloads using `guide-index.sqlite3`, and accepts `--limit 20` for a trial. A new listing snapshot requires a fresh index. Use a separate staging folder to retain an earlier snapshot.
4. Database creation is transactional. The verified database replaces its predecessor only after integrity and domain checks. Use `--sample 20` for a separate, non-exportable `sample.sqlite3`. Rebuild after the last page of guides has been processed. Check `exclusions` for unresolved inputs.
5. The report verifies and copies approved replays into `$library/replays`. Use a fresh output folder when narrowing the corpus. Existing recordings are never deleted or overwritten. Open `index.html` in a recent Chrome or Edge with support for `DecompressionStream`. Keep `viewer-data` and `replays` beside it. The footer links to optional local reports named `coach-examples.html` and `mmr-study.html` when present at generation time. The builder does not create these personal reports. Links to the original sources require the internet. Browsing and searching the library work offline.
6. Review the cohort coverage and then optionally refresh the small embedded ranges and run tests.

```powershell
python -I -X utf8 scripts/coach-lab/export-references.py $library src-tauri/skills/sc2-replay-coach/tournaments.json
python -I -X utf8 scripts/coach-lab/test_lab.py
node node_modules/vitest/vitest.mjs run coach-corpus postmatch-facts
cargo test --manifest-path src-tauri/Cargo.toml --lib --locked --no-default-features coach::skill::tournament
```

## How to read the measurements

* `build_orders` contains the entire game, sorted per side by `seq`. All times use the Faster clock of 22.4 loops per second. A site may be interrupted or unfinished. A production start inferred from a finished unit is labelled `reconstructed`. A missing start means only the completion was observed. Never treat a completed-unit trace as a record of every button press, cancelled order or queue.
* `comparisons` contains the most recent snapshot up to each minute, at most twelve seconds old, through minute 20. A missing value stays unknown. The supply denominator is capped at 200 per player. Raw used supply can temporarily exceed that. Force investment in minerals plus gas is distinct from army supply.
* For each patch, oriented matchup and time, take one median per corroborated handle. Use the 25th and 75th percentiles across those medians, with at least five distinct handles and twenty observations. The app receives only these ranges at 4, 6 and 8 minutes if that replay has a corresponding fresh observation. Do not fill missing patches from a neighbouring patch. Pressure, plan and survival until the sample all affect the result.
* `guide`, `guide_step` and `guide_source` keep written sequences separate from the verified replay pool. Multiple original links can credit the same sequence. Inspect the source before treating a timing as an executable build.

```sql
SELECT * FROM exclusions ORDER BY source, reason;
SELECT patch, COUNT(*) AS games FROM game GROUP BY patch;
SELECT player, matchup, COUNT(*) AS examples
FROM named_tournament_examples
WHERE player IN ('Maru','Clem','Serral','Reynor','sOs','Stats')
GROUP BY player, matchup;
SELECT seq,kind,name,start_s,end_s,timing,status
FROM build_orders WHERE side_id = :side ORDER BY seq;
SELECT at_s,workers,worker_delta,used,army_cost_delta
FROM comparisons WHERE side_id = :side ORDER BY at_s;
```

## Check skill estimates separately

A tournament performance describes decisions in a given situation. The optional MMR recorded on tournament accounts can be absent, a placement rating, or a label from a different region. It is never a target or prediction in this library.

For an authorized local ladder archive, send a UTF‑8 JSON array of absolute replay paths to `node --import tsx scripts/coach-lab/measure-ladder.ts` on standard input. Pass its JSON output to `python -I -X utf8 scripts/coach-lab/evaluate.py` on standard input. These tools do not open the Adjutant database or send traffic. The first step emits anonymous per-run groups with ratings and measurements for local evaluation. Keep these records private.

The test compares a constant median with APM, four-minute macro features, and a combined regression. It removes dominant accounts, uses at most one seat per game and player per patch, and tests held-out players. The separate 5.0.15 to 5.0.17 comparison also excludes all overlapping accounts. Mean absolute error and signed bias are cohort diagnostics. A narrow or single-account sample cannot validate performance across all leagues. Do not derive a universal correction from a handful of coach reviews. Keep production estimates blind to the actual ratings until the review has finished.
