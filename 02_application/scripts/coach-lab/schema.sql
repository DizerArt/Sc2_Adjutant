PRAGMA user_version=1;
CREATE TABLE meta (field TEXT PRIMARY KEY, value TEXT NOT NULL) WITHOUT ROWID;
CREATE TABLE archive (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL, url TEXT NOT NULL, sha256 TEXT UNIQUE NOT NULL
);
-- A recording is a file. Several different recordings may identify one game.
CREATE TABLE game (
  id INTEGER PRIMARY KEY, replay_key TEXT UNIQUE NOT NULL,
  sha256 TEXT UNIQUE NOT NULL, played_at TEXT NOT NULL, map TEXT NOT NULL,
  patch TEXT NOT NULL CHECK(patch <> '5.0.16'), base_build INTEGER NOT NULL,
  ticks INTEGER NOT NULL CHECK(ticks>0), seconds REAL NOT NULL CHECK(seconds>0)
);
CREATE TABLE provenance (
  game_id INTEGER NOT NULL REFERENCES game, recording TEXT NOT NULL, archive_id INTEGER NOT NULL REFERENCES archive,
  member TEXT NOT NULL, url TEXT NOT NULL, original_member TEXT,
  PRIMARY KEY(game_id,recording,archive_id,member)
) WITHOUT ROWID;
-- Do not infer identity or league from nickname alone. An event path corroborates a tournament handle,
-- never a Battle.net account. Replay MMR can be missing or unrelated to the tournament race.
CREATE TABLE side (
  id INTEGER PRIMARY KEY, game_id INTEGER NOT NULL REFERENCES game, pid INTEGER NOT NULL,
  handle TEXT NOT NULL, player TEXT, identification TEXT NOT NULL,
  race TEXT NOT NULL CHECK(race IN ('Terran','Protoss','Zerg')), matchup TEXT NOT NULL,
  result TEXT NOT NULL CHECK(result IN ('win','loss')),
  starting_workers INTEGER NOT NULL CHECK(starting_workers=12),
  apm INTEGER, replay_mmr INTEGER, home_x REAL, home_y REAL,
  UNIQUE(game_id,pid)
);
CREATE TABLE item (
  id INTEGER PRIMARY KEY, name TEXT NOT NULL, kind TEXT NOT NULL, UNIQUE(kind,name)
);
-- Times are SC2 game loops at Faster speed (22.4 loops per real second).
-- A missing order time stays NULL. end_tick on interrupted construction is the loss time.
CREATE TABLE step (
  side_id INTEGER NOT NULL REFERENCES side, seq INTEGER NOT NULL,
  item_id INTEGER NOT NULL REFERENCES item, start_tick INTEGER, end_tick INTEGER,
  basis INTEGER NOT NULL CHECK(basis IN (0,1,2)),
  status INTEGER NOT NULL CHECK(status IN (0,1,2)),
  x REAL, y REAL,
  CHECK(start_tick IS NOT NULL OR end_tick IS NOT NULL),
  CHECK(start_tick IS NULL OR end_tick IS NULL OR end_tick>=start_tick),
  PRIMARY KEY(side_id,seq)
) WITHOUT ROWID;
CREATE TABLE checkpoint (
  side_id INTEGER NOT NULL REFERENCES side, at_s INTEGER NOT NULL,
  sample_tick INTEGER NOT NULL, workers INTEGER, bank_m INTEGER, bank_g INTEGER,
  income_m INTEGER, income_g INTEGER, army_m INTEGER, army_g INTEGER,
  lost_m INTEGER, lost_g INTEGER, used REAL, cap REAL CHECK(cap<=200),
  PRIMARY KEY(side_id,at_s)
) WITHOUT ROWID;
-- Guide buckets are labels supplied by the site, not precise game versions.
-- Plans cannot enter replay-backed benchmark views.
CREATE TABLE guide (
  id INTEGER PRIMARY KEY, fingerprint TEXT NOT NULL UNIQUE,
  matchup TEXT NOT NULL, site_patch_group TEXT NOT NULL CHECK(site_patch_group <> '5.0.16'),
  title TEXT NOT NULL, style TEXT, published TEXT NOT NULL
);
CREATE TABLE guide_source (
  source_id INTEGER PRIMARY KEY, guide_id INTEGER NOT NULL REFERENCES guide,
  title TEXT NOT NULL, url TEXT UNIQUE NOT NULL, published TEXT NOT NULL, retrieved TEXT NOT NULL
);
CREATE TABLE guide_step (
  guide_id INTEGER NOT NULL REFERENCES guide, seq INTEGER NOT NULL, row_group INTEGER NOT NULL,
  seconds INTEGER, supply INTEGER, kind TEXT NOT NULL, item TEXT NOT NULL, quantity INTEGER NOT NULL,
  PRIMARY KEY(guide_id,seq)
) WITHOUT ROWID;
CREATE TABLE exclusions (
  source TEXT NOT NULL, reason TEXT NOT NULL, count INTEGER NOT NULL,
  PRIMARY KEY(source,reason)
) WITHOUT ROWID;
CREATE VIEW build_orders AS
  SELECT s.id side_id, g.id game_id, g.played_at,g.patch,g.map,s.player,s.handle,s.identification,
         s.race,s.matchup,s.result,s.starting_workers,s.apm,s.replay_mmr,
         st.seq, i.kind,i.name,
         round(st.start_tick/22.4,2) AS start_s,round(st.end_tick/22.4,2) AS end_s,
         CASE st.basis WHEN 0 THEN 'tracker' WHEN 1 THEN 'reconstructed' ELSE 'completion-only' END AS timing,
         CASE st.status WHEN 0 THEN 'finished' WHEN 1 THEN 'interrupted' ELSE 'unfinished' END AS status,
         st.x,st.y
  FROM side s JOIN game g ON g.id=s.game_id JOIN step st ON st.side_id=s.id JOIN item i ON i.id=st.item_id;
CREATE VIEW comparisons AS
  SELECT g.id game_id,g.patch,g.map,g.played_at,s.id side_id,s.player,s.identification,s.matchup,s.result,
         c.at_s,c.workers,c.used,c.cap,c.income_m,c.income_g,c.bank_m,c.bank_g,c.army_m,c.army_g,c.lost_m,c.lost_g,
         o.player opponent, c.workers-b.workers AS worker_delta,
         (c.army_m+c.army_g)-(b.army_m+b.army_g) AS army_cost_delta, c.used-b.used AS supply_delta,
         c.income_m-b.income_m AS mineral_rate_delta, c.income_g-b.income_g AS gas_rate_delta
  FROM game g JOIN side s ON s.game_id=g.id JOIN side o ON o.game_id=g.id AND s.id<>o.id
       JOIN checkpoint c ON c.side_id=s.id JOIN checkpoint b ON b.side_id=o.id AND b.at_s=c.at_s;
CREATE VIEW opening_counts AS
  SELECT patch,matchup,count(*) AS observed_sides,count(DISTINCT g.id) AS games,
         count(DISTINCT player) AS recognized_handles,count(s.replay_mmr) AS with_replay_mmr
    FROM game g JOIN side s ON s.game_id=g.id GROUP BY patch,matchup;
CREATE VIEW named_tournament_examples AS
  SELECT g.id game_id,g.patch,g.map,g.played_at,s.id side_id,s.player,s.matchup,s.result,
         o.player opponent,s.apm,s.replay_mmr,g.sha256
    FROM game g JOIN side s ON s.game_id=g.id JOIN side o ON o.game_id=g.id AND s.id<>o.id
    WHERE s.identification='event-path';
