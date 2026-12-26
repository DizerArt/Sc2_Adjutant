"""Build the separate, offline coach research database. Never open the user profile."""
import argparse
import collections
import datetime as dt
import gzip
import hashlib
import json
import os
import re
import sqlite3
import time
from pathlib import Path
from urllib.parse import urlparse

BASIS = {'tracker': 0, 'reconstructed': 1, 'completion-only': 2}
STATUS = {'finished': 0, 'interrupted': 1, 'unfinished': 2}
STATS = ('at', 'tick', 'workers', 'bankM', 'bankG', 'incomeM', 'incomeG', 'armyM', 'armyG',
         'lossesM', 'lossesG', 'used', 'cap')
# Explicit, conservative display aliases. Do not equate an anonymous barcode,
# ladder account, or alternate spelling with a tournament participant.
ALIASES = {
    'clem': 'Clem', 'liquidclem': 'Clem', 'serral': 'Serral', 'reynor': 'Reynor',
    'maru': 'Maru', 'vitmaru': 'Maru', 'stats': 'Stats', 'sos': 'sOs', 's0s': 'sOs',
    'stzsos': 'sOs', 'szsos': 'sOs', 'maxpax': 'MaxPax', 'byun': 'ByuN',
    'gumiho': 'GuMiho', 'heromarine': 'HeroMarine', 'showtime': 'ShoWTimE',
    'dark': 'Dark', 'lambo': 'Lambo', 'solar': 'Solar', 'classic': 'Classic',
    'cure': 'Cure', 'oliveira': 'Oliveira', 'spirit': 'Spirit', 'rogue': 'Rogue',
    'shin': 'SHIN', 'astrea': 'Astrea', 'scarlett': 'Scarlett', 'bunny': 'Bunny',
    'zoun': 'Zoun', 'trigger': 'trigger', 'elazer': 'Elazer', 'neeb': 'Neeb',
    'sznightmare': 'NightMare', 'nightmare': 'NightMare', 'geralt': 'Gerald', 'gerald': 'Gerald',
    'vitryung': 'Ryung', 'ryung': 'Ryung', 'liquidmana': 'MaNa', 'mana': 'MaNa',
    'liquidelazer': 'Elazer', 'falconssolar': 'Solar', 'vitsolar': 'Solar',
    'liquidsnute': 'Snute', 'liquidthermy': 'uThermal', 'liquidtlo': 'TLO',
}
PATH_ALIASES = {'sOs': ['s0s'], 'HeroMarine': ['gabe'], 'Gerald': ['geralt']}


def label(handle, sources):
    name = handle.strip()
    if not name or re.fullmatch(r'[iIlL1|]{3,}|[0-9]{6,}', name) or name.casefold() in {'player', 'barcode', 'anonymous'}:
        return None, 'unresolved'
    player = ALIASES.get(name.casefold(), name)
    tokens = {name.casefold(), player.casefold(), *PATH_ALIASES.get(player, [])}
    for ref in sources:
        words = re.findall(r'[^\W_]+', (ref.get('original') or ref['member']).casefold())
        if tokens.intersection(words):
            return player, 'event-path'
    return player, 'handle-only'


def archive_ref(db, refs, source):
    sha = source['pack_sha256']
    if not re.fullmatch('[a-f0-9]{64}', sha):
        raise ValueError('Bad pack digest')
    for key in ('source', 'url'):
        url = urlparse(source[key])
        if url.scheme != 'https' or not url.netloc or url.username or url.password:
            raise ValueError('Only public HTTPS sources are supported')
    if sha not in refs:
        refs[sha] = db.execute('INSERT INTO archive(name,url,sha256) VALUES (?,?,?)',
                               (source['event'], source['source'], sha)).lastrowid
    return refs[sha]


def insert_side(db, inventory, game, p, opponent, sources):
    player, level = label(p['name'], sources)
    matchup = p['race'][0] + 'v' + opponent['race'][0]
    side = db.execute('INSERT INTO side VALUES(NULL,?,?,?,?,?,?,?,?,?,?,?,?,?)', (
        game, p['pid'], p['name'], player, level, p['race'], matchup, p['result'], p['startWorkers'],
        p['apm'], p['reportedMmr'], p.get('x'), p.get('y'))).lastrowid
    steps = []
    for seq, row in enumerate(p['steps'], 1):
        key = (row['item'], row['kind'])
        if key not in inventory:
            inventory[key] = db.execute('INSERT INTO item(name,kind) VALUES (?,?)', key).lastrowid
        steps.append((side, seq, inventory[key], row.get('start'), row.get('end'),
                      BASIS[row['basis']], STATUS[row['status']], row.get('x'), row.get('y')))
    db.executemany('INSERT INTO step VALUES (?,?,?,?,?,?,?,?,?)', steps)
    db.executemany('INSERT INTO checkpoint VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
                   ((side, *(point.get(f) for f in STATS)) for point in p['points']))


def game_error(d):
    if 'reason' in d:
        return d['reason']
    if not re.fullmatch(r'(?:3|4|5)\.\d+\.\d+', d['patch']) or d['patch'] == '5.0.16':
        return 'excluded-patch'
    if d['playedAt'] < '2015-11-10' or not re.fullmatch('[0-9a-f]{64}', d['gameKey']):
        return 'metadata'
    if len(d['players']) != 2 or any(p['startWorkers'] != 12 for p in d['players']):
        return 'non-12-start'
    a, b = d['players']
    if {a['result'], b['result']} != {'win', 'loss'} or a['pid'] == b['pid']:
        return 'unsupported-roster'
    if not all(p['steps'] for p in [a, b]):
        return 'no-steps'
    return None


def replays(db, root, sample):
    inventory, archives, games = {}, {}, {}
    skipped = collections.Counter()
    manifest = (root / 'manifest.jsonl').read_text('utf-8').splitlines()
    for i, line in enumerate(manifest, 1):
        row = json.loads(line)
        recording = row['sha256']
        if not re.fullmatch('[0-9a-f]{64}', recording):
            raise ValueError('Invalid recording digest')
        path = root / 'parsed-v3' / (recording + '.json.gz')
        if not path.is_file() and sample:
            continue
        with gzip.open(path, 'rt', encoding='utf-8') as stream:
            data = json.load(stream)
        if data['sha256'] != recording:
            raise ValueError('Recording key mismatch')
        reason = game_error(data)
        if reason:
            skipped[reason] += 1
            continue
        sources = row['sources']
        if not sources:
            raise ValueError('Missing provenance')
        key = data['gameKey']
        if key in games:
            game = games[key]
            skipped['another-recording'] += 1
        else:
            game = db.execute('INSERT INTO game VALUES (NULL,?,?,?,?,?,?,?,?)', (
                key, recording, data['playedAt'], data['map'], data['patch'], data['build'],
                data['ticks'], data['seconds'])).lastrowid
            games[key] = game
            a, b = data['players']
            insert_side(db, inventory, game, a, b, sources)
            insert_side(db, inventory, game, b, a, sources)
        for source in sources:
            pack = archive_ref(db, archives, source)
            db.execute('INSERT OR IGNORE INTO provenance VALUES(?,?,?,?,?,?)',
                       (game, recording, pack, source['member'], source['url'], source.get('original')))
        if i % 1000 == 0:
            print('Checked replay files', i, 'of', len(manifest), flush=True)
        if sample and len(games) >= sample:
            break
    if not games:
        raise ValueError('No verified matches')
    db.executemany("INSERT INTO exclusions VALUES('recordings',?,?)", sorted(skipped.items()))
    print('Games', len(games), 'recordings excluded', dict(skipped), flush=True)

# The LotV site also accepts campaign units and co-op guides. Match the
# application's ladder roster before admitting a written sequence. These are
# patch *groups* displayed by the site, never a substitute for a replay header.
GUIDE_GROUPS = {'Pre-3.8.0', '3.8.0', '3.15.0', '4.0.0', '4.7.1', '4.11.0', '5.0.11', '5.0.17'}
CATALOG = json.loads((Path(__file__).resolve().parents[2] / 'resources/sc2-build-catalog.json').read_text('utf-8'))
LADDER = {
    race[0]: {item.casefold() for kind in ('unit', 'building') for item in content[kind]}
    for race, content in CATALOG.items()
}
LADDER['T'].update({'hellbat', 'viking', 'techlab', 'reactor'})
LADDER['P'].update({'templararchives', 'mothershipcore'})
LADDER['Z'].update({'lurker', 'lurkerden', 'swarmhost', 'changeling', 'egg', 'nydusworm'})
OTHER_FORMAT = re.compile(
    r'\b(?:hots|wol|heart of the swarm|wings of liberty|co[ -]?op|campaign|team games?|'
    r'teams?|archon mode|vs\.? (?:elite )?(?:ai|computer)|[234]\s*v(?:s\.?)?\s*[234]|'
    r'tests?|testing|placeholder|draft|wip|sandbox|(?:6|8)[ -]?pool|'
    r'(?:6|8|eight)[ -]*(?:worker|scv|probe|drone)s?|5\.0\.16)\b', re.I)


def normalize_step(record):
    # Authors can put the quantity either inside or immediately after the unit span.
    ordinal, second, supply, kind, name, count = record
    suffix = re.fullmatch(r'(.+?)\s+[x×]\s*(\d{1,3})( \(Chrono Boost\))?', name, re.I)
    if suffix and count == 1:
        name, count = suffix[1] + (suffix[3] or ''), int(suffix[2])
    return [ordinal, second, supply, kind, name, count]


def guide_error(row, actions):
    if row['status'] != 'guide-only':
        return row['status'] or 'not-retrieved'
    if not row['published'] or row['published'] < '2015-11-10':
        return 'unconfirmed-era'
    if '2026-06-22' <= row['published'] < '2026-10-07' or row['patch_bucket'] == '5.0.16':
        return 'eight-worker-era'
    if row['patch_bucket'] not in GUIDE_GROUPS:
        return 'unknown-patch'
    if (row['published'] >= '2026-10-07') != (row['patch_bucket'] == '5.0.17'):
        return 'ambiguous-era'
    if OTHER_FORMAT.search(row['title']):
        return 'off-topic'
    if not re.fullmatch('[TPZ]v[TPZX]', row['matchup']) or len(actions) < 3:
        return 'no-opening'
    supplies = [s[2] for s in actions if s[2] is not None]
    if not supplies or not 12 <= supplies[0] <= 22:
        return 'unconfirmed-start'
    if any(n < 0 or n > 200 for n in supplies) or any(r[5] < 1 or r[5] > 200 for r in actions):
        return 'bad-count'
    race = row['matchup'][0]
    for _, _, _, kind, name, _ in actions:
        if kind in {'unit', 'building'}:
            compact = name.removesuffix(' (Chrono Boost)').replace(' ', '').casefold()
            if compact not in LADDER[race]:
                return 'unknown-or-mismatched-roster'
    # Low starting supply alone cannot disqualify an entire later Zerg
    # sequence, since a Drone becomes the building. Only gate the first row.
    stamps = [s[1] for s in actions if s[1] is not None]
    if actions[0][1] is not None and actions[0][1] > 120:
        return 'late-first-step'
    if any(b + 5 < a for a, b in zip(stamps, stamps[1:])):
        return 'inconsistent-timing'
    if not any(r[3] == 'building' for r in actions):
        return 'no-building'
    return None


def plans(db, root):
    guide_index = root / 'guide-index.sqlite3'
    if not guide_index.is_file():
        return
    with sqlite3.connect(guide_index.resolve().as_uri()+'?mode=ro', uri=True) as src:
        src.row_factory = sqlite3.Row
        imported = src.execute('SELECT * FROM guides ORDER BY published,id').fetchall()
    src.close()
    seen = {}
    skipped = collections.Counter()
    for row in imported:
        # A site's placeholder "Action" refers to a free-text note in a
        # different column. It is not a unit or an order for the roster.
        actions = [item for item in map(normalize_step, json.loads(row['actions'] or '[]'))
                   if item[4].removesuffix(' (Chrono Boost)') != 'Action']
        error = guide_error(row, actions)
        if error:
            skipped[error] += 1
            continue
        if row['url'] != 'https://lotv.spawningtool.com/build/' + str(row['id']) + '/':
            raise ValueError('Unexpected public guide URL')
        signature = [row['matchup'], row['patch_bucket'], [action[1:] for action in actions]]
        fingerprint = hashlib.sha256(json.dumps(signature, ensure_ascii=False).encode()).hexdigest()
        if fingerprint not in seen:
            seen[fingerprint] = row['id']
            db.execute('INSERT INTO guide VALUES (?,?,?,?,?,?,?)',
                       (row['id'], fingerprint, row['matchup'], row['patch_bucket'], row['title'],
                        row['category'], row['published']))
            db.executemany('INSERT INTO guide_step VALUES (?,?,?,?,?,?,?,?)',
                           ((row['id'], i, *s) for i, s in enumerate(actions, 1)))
        db.execute('INSERT INTO guide_source VALUES (?,?,?,?,?,?)',
                   (row['id'], seen[fingerprint], row['title'], row['url'], row['published'], row['retrieved']))
    db.executemany("INSERT INTO exclusions VALUES('guides',?,?)", sorted(skipped.items()))
    print('Distinct guide sequences', len(seen), 'excluded', dict(skipped), flush=True)


def validate(db):
    n = db.execute('SELECT count(*) FROM game').fetchone()[0]
    if n == 0 or db.execute('SELECT count(*) FROM side').fetchone()[0] != 2*n:
        raise ValueError('Expected two sides per match')
    if db.execute('SELECT count(DISTINCT game_id) FROM provenance').fetchone()[0] != n:
        raise ValueError('A source is missing')
    if db.execute('SELECT 1 FROM game WHERE abs(seconds*22.4-ticks)>1 LIMIT 1').fetchone():
        raise ValueError('Invalid game speed')
    if db.execute('PRAGMA foreign_key_check').fetchone() is not None:
        raise ValueError('Missing reference')
    if db.execute('PRAGMA integrity_check').fetchall() != [('ok',)]:
        raise ValueError('Integrity check failed')
    print({name: db.execute('SELECT count(*) FROM '+name).fetchone()[0] for name in
           ('archive','game','side','step','checkpoint','guide','guide_source','guide_step')}, flush=True)


def build(root, sample, staging=None):
    root.mkdir(exist_ok=True, parents=True)
    source = staging or root
    started = time.monotonic()
    target = root / ('sample.sqlite3' if sample else 'coach.sqlite3')
    tmp = target.with_suffix('.' + str(os.getpid()) + '.new')
    if tmp.exists() or tmp.is_symlink() or target.is_symlink():
        raise ValueError('Unsafe output path')
    db = sqlite3.connect(tmp)
    try:
        # Stream to a new file, verify before replacing a previous local build.
        db.executescript('PRAGMA journal_mode=MEMORY; PRAGMA synchronous=OFF; PRAGMA cache_size=-98304;')
        db.executescript(Path(__file__).with_name('schema.sql').read_text('utf8'))
        db.execute('BEGIN')
        db.executemany('INSERT INTO meta VALUES (?,?)', [
            ('created_utc',dt.datetime.now(dt.timezone.utc).isoformat(timespec='seconds')),
            ('source','public-tournament-and-guide-research'),('schema','1'),
            ('sample',str(sample or 0)), ('rules','LotV Faster 1v1, two human players, 12+12, exclude 5.0.16')])
        replays(db, source, sample)
        plans(db, source)
        db.execute('CREATE INDEX by_patch ON game(patch,played_at)')
        db.execute('CREATE INDEX by_player ON side(player COLLATE NOCASE,matchup)')
        db.execute('CREATE INDEX by_matchup ON side(matchup,game_id)')
        db.execute('CREATE INDEX guides_by_matchup ON guide(matchup,site_patch_group)')
        db.execute('CREATE INDEX guide_sources ON guide_source(guide_id)')
        db.commit()
        validate(db)
    finally:
        db.close()
    os.replace(tmp,target)
    print(target.name, round(target.stat().st_size/1048576,1), 'MiB in', round(time.monotonic()-started,1), 's')


if __name__ == '__main__':
    cli = argparse.ArgumentParser(description=__doc__)
    cli.add_argument('folder', type=Path)
    cli.add_argument('--staging', type=Path, help='Separate raw manifest, parse cache and guide index')
    cli.add_argument('--sample', type=int, help='Build a separate small test database')
    opts=cli.parse_args()
    if opts.sample is not None and opts.sample<=0:
        cli.error('Sample size must be positive')
    build(opts.folder, opts.sample, opts.staging)
