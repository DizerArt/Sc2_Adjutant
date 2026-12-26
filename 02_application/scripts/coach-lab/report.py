"""Build the portable, offline browser for this local corpus. No web server."""
import argparse
import base64
import collections
import gzip
import hashlib
import re
import json
import os
import sqlite3
import statistics
from pathlib import Path

HERE = Path(__file__).parent
BATCH = 80
MARKS = (180, 240, 360, 480, 600, 720, 900, 1200)


def safe_json(value):
    return json.dumps(value, ensure_ascii=False, separators=(',', ':'), allow_nan=False).replace('<', '\\u003c')


def local_reports(folder):
    # Local supplements can contain private observations. Never include them
    # in the catalog or discover arbitrary files in the output directory.
    links = []
    for name, title in (('coach-examples.html', 'Примеры разбора'), ('mmr-study.html', 'Проверка MMR')):
        path = folder / name
        if not path.is_symlink() and path.is_file():
            links.append(f'<a href="{name}" target="_blank" rel="noopener noreferrer">{title}</a>')
    return '<nav aria-label="Исследования">' + ''.join(links) + '</nav>' if links else ''


def publish(path, text):
    temp = path.with_suffix('.' + str(os.getpid()) + '.new')
    if temp.exists() or temp.is_symlink() or path.is_symlink():
        raise ValueError('Unsafe viewer output')
    with temp.open('x', encoding='utf8') as out:
        out.write(text)
    temp.replace(path)


def benchmarks(db):
    """Summarize each handle once per cohort. Exclude unresolved aliases and paper guides."""
    samples = collections.defaultdict(lambda: collections.defaultdict(list))
    for patch, matchup, player, at, workers, used, army, income in db.execute("""
        SELECT g.patch, s.matchup, lower(s.player), c.at_s, c.workers, c.used,
               c.army_m+c.army_g, c.income_m+c.income_g
        FROM checkpoint c JOIN side s ON c.side_id=s.id JOIN game g ON g.id=s.game_id
        WHERE s.identification='event-path' AND s.player IS NOT NULL
    """):
        if at not in MARKS or None in (workers, used, army, income):
            continue
        samples[patch, matchup, at][player].append((workers, used, army, income))
    results = collections.defaultdict(list)
    for (patch, matchup, at), people in sorted(samples.items()):
        n = sum(map(len, people.values()))
        if n < 20 or len(people) < 5:
            continue
        values = [tuple(map(statistics.median, zip(*rows))) for rows in people.values()]
        results[patch + '/' + matchup].append([at, n, len(people),
            *[[round(v, 1) for v in statistics.quantiles(column, n=4, method='inclusive')]
              for column in zip(*values)]])
    return results


def verified_replays(staging, folder, db):
    """Only materialize approved games, never an 8-worker or unparsed replay."""
    approved = folder / 'replays'
    source = staging / 'replays'
    if (source.is_symlink() or approved.is_symlink() or approved.resolve().parent != folder.resolve()
            or approved.resolve() == source.resolve()):
        raise ValueError('Use distinct staging and local playback folders')
    approved.mkdir(exist_ok=True)
    total = 0
    for sha, in db.execute('SELECT sha256 FROM game ORDER BY id'):
        if not re.fullmatch('[a-f0-9]{64}', sha):
            raise ValueError('Invalid game hash')
        name = sha + '.SC2Replay'
        target = approved / name
        replay = target if target.exists() else source / name
        if replay.is_symlink() or target.is_symlink() or not 1 <= replay.stat().st_size <= 8 * 1024 * 1024:
            raise ValueError('Unexpected replay file')
        data = replay.read_bytes()
        if not data.startswith(b'MPQ') or hashlib.sha256(data).hexdigest() != sha:
            raise ValueError('Replay digest mismatch')
        if replay != target:
            # Never overwrite an existing replay or copy a partial file into the viewer.
            with target.open('xb') as f:
                f.write(data)
        total += 1
        if total % 2500 == 0:
            print('Playback files', total, flush=True)
    return total


def make_browser(folder, db):
    catalog = {'batch': BATCH, 'meta': dict(db.execute('SELECT * FROM meta'))}
    catalog['counts'] = {name: db.execute('SELECT count(*) FROM '+name).fetchone()[0]
                         for name in ('game', 'side', 'guide', 'archive', 'guide_source', 'step')}
    catalog['items'] = {i: (kind, name) for i, kind, name in db.execute('SELECT id,kind,name FROM item')}
    catalog['events'] = {i: (name, url) for i, name, url in db.execute('SELECT id,name,url FROM archive')}
    catalog['sides'] = [dict(row) for row in db.execute("""
        SELECT s.id AS i, g.id AS g, substr(g.played_at,1,10) AS d, g.patch AS p,
               g.map AS map, round(g.seconds) AS sec, s.matchup AS m,
               coalesce(s.player,s.handle) AS n, s.identification='event-path' AS e,
               coalesce(o.player,o.handle) AS o, o.id AS rival, s.result='win' AS w,
               (SELECT min(archive_id) FROM provenance p WHERE p.game_id=g.id) AS a
        FROM game g JOIN side s ON s.game_id=g.id JOIN side o ON o.game_id=g.id AND o.id<>s.id
        ORDER BY g.played_at DESC,g.id,s.id
    """)]
    catalog['guides'] = [dict(r) for r in db.execute("""
        SELECT g.id AS i,g.title AS n,g.matchup AS m,g.published AS d,
               g.site_patch_group AS p,g.style, count(t.seq) AS steps
        FROM guide g JOIN guide_step t ON t.guide_id=g.id GROUP BY g.id
        ORDER BY g.published DESC,g.id DESC
    """)]
    catalog['bench'] = benchmarks(db)
    catalog['patches'] = sorted({row['p'] for row in catalog['sides']},
                                key=lambda s: [int(x) for x in s.split('.')], reverse=True)
    data = folder / 'viewer-data'
    if data.is_symlink():
        raise ValueError('Unsafe viewer directory')
    data.mkdir(exist_ok=True)
    def write_chunk(key, records):
        packed = gzip.compress(safe_json(records).encode('utf8'), compresslevel=2, mtime=0)
        publish(data / (key+'.js'), 'loadLocal("'+key+'","'+base64.b64encode(packed).decode('ascii')+'");\n')
    guides = {r['i']: {'steps': [], 'sources': []} for r in catalog['guides']}
    for row in db.execute('SELECT guide_id,seconds,supply,kind,item,quantity FROM guide_step ORDER BY guide_id,seq'):
        guides[row[0]]['steps'].append(tuple(row)[1:])
    for row in db.execute('SELECT guide_id,url,published FROM guide_source ORDER BY guide_id,source_id'):
        guides[row[0]]['sources'].append(tuple(row)[1:])
    write_chunk('plans', guides)
    games = db.execute('SELECT COALESCE(max(id),0) FROM game').fetchone()[0]
    for begin in range(1, games+1, BATCH):
        span = (begin, begin+BATCH)
        sides = {row['id']: {'apm':row['apm'], 'steps':[], 'points':[]} for row in db.execute(
            'SELECT id,apm FROM side WHERE game_id>=? AND game_id<?', span)}
        rows = {r[0]: {'sha':r[1], 'sources':[]} for r in db.execute(
            'SELECT id,sha256 FROM game WHERE id>=? AND id<?', span)}
        for game, archive, member in db.execute(
                'SELECT game_id,archive_id,coalesce(original_member,member) FROM provenance WHERE game_id>=? AND game_id<?',span):
            rows[game]['sources'].append([archive,member])
        for i, side in sides.items():
            side['steps'] = [tuple(row) for row in db.execute("""
                SELECT item_id,start_tick,end_tick,basis,status FROM step WHERE side_id=? ORDER BY seq
            """,(i,))]
            side['points'] = [tuple(row) for row in db.execute("""
                SELECT at_s,workers,used,army_m+army_g,income_m+income_g,bank_m,bank_g,cap,sample_tick
                FROM checkpoint WHERE side_id=? ORDER BY at_s
            """,(i,))]
        write_chunk('matches'+str(begin//BATCH), {'maps':rows,'sides':sides})
    page = (HERE / 'report.html').read_text('utf8')
    page = page.replace('__REPORTS__', local_reports(folder))
    page = page.replace('__STYLE__', (HERE / 'report.css').read_text('utf8'))
    page = page.replace('__LOGIC__', (HERE / 'report.js').read_text('utf8'))
    publish(folder/'index.html', page.replace('__CATALOG__',safe_json(catalog)))
    print('Local viewer',folder / 'index.html',catalog['counts'],'patch and matchup cohorts',len(catalog['bench']))


if __name__ == '__main__':
    cli = argparse.ArgumentParser(description=__doc__)
    cli.add_argument('folder', type=Path)
    cli.add_argument('--staging', type=Path, help='Copy only accepted replay files for local playback')
    opt = cli.parse_args()
    con = sqlite3.connect((opt.folder/'coach.sqlite3').resolve().as_uri()+'?mode=ro', uri=True)
    con.row_factory = sqlite3.Row
    try:
        if con.execute('PRAGMA user_version').fetchone()[0] != 1:
            raise ValueError('Unexpected corpus version')
        if opt.staging:
            print('Verified replay files', verified_replays(opt.staging, opt.folder, con), flush=True)
        make_browser(opt.folder,con)
    finally:
        con.close()
