"""Offline regression tests. No game installation, network, player DB or API key required."""
import contextlib
import gzip
import hashlib
import io
import json
import runpy
import sqlite3
import sys
import tempfile
import unittest
import zipfile
from pathlib import Path

HERE = Path(__file__).parent.resolve()
sys.dont_write_bytecode = True
sys.path.insert(0, str(HERE))
import database
import evaluate
import guides
import report
import stage


def db():
    conn = sqlite3.connect(':memory:')
    conn.executescript((HERE / 'schema.sql').read_text('utf-8'))
    return conn


def recording(digest='f' * 64):
    def seat(pid, result, name):
        return dict(pid=pid, name=name, race='Terran', result=result, startWorkers=12,
                    apm=100, reportedMmr=4000, steps=[dict(item='Marine', kind='unit', end=124,
                    basis='completion-only', status='finished')], points=[])
    return dict(sha256=digest, gameKey='e'*64, patch='5.0.17', playedAt='2026-11-24', build=98745,
                map='Test', ticks=2240, seconds=100, players=[seat(1, 'win', 'Maru'),seat(2,'loss','IIIIII')])


def guide(title='A guide', group='5.0.17', day='2026-11-24', race='TvZ'):
    return dict(title=title, status='guide-only', patch_bucket=group, published=day, matchup=race)


def plan():
    return [[0, 15, 14, 'building', 'Supply Depot', 1], [1, 42, 16, 'building', 'Barracks', 1],
            [2, 67, 18, 'unit', 'Reaper', 1]]


class StagingTest(unittest.TestCase):
    def test_reports_are_optional_and_restricted_to_known_files(self):
        with tempfile.TemporaryDirectory() as work:
            folder = Path(work)
            (folder/'personal.html').write_text('private')
            self.assertEqual(report.local_reports(folder), '')
            (folder/'coach-examples.html').write_text('example data')
            links = report.local_reports(folder)
            self.assertIn('href="coach-examples.html"', links)
            self.assertNotIn('personal', links)
            self.assertNotIn('example data', links)
            self.assertNotIn('mmr-study', links)
            (folder/'mmr-study.html').write_text('study')
            self.assertIn('href="mmr-study.html"', report.local_reports(folder))

    def test_source_reference_is_not_a_filename_match(self):
        manifest = json.loads((HERE/'sources.json').read_text('utf8'))
        self.assertEqual(len({s['url'] for s in manifest}), len(manifest))
        self.assertTrue(all(stage.source_url(s['url']) for s in manifest))
        raw = b'MPQtest'
        key = hashlib.sha256(raw).hexdigest()
        with tempfile.TemporaryDirectory() as work:
            folder = Path(work)
            pack = folder / 'repacked.zip'
            with zipfile.ZipFile(pack,'w') as archive:
                archive.writestr('folder/game.SC2Replay', raw)
            source = {'event':'Example', 'url':'https://example.org/archive', 'replays':1,
                      'replay_set_sha256':hashlib.sha256(key.encode('ascii')).hexdigest()}
            sha = stage.digest(pack)
            self.assertEqual(stage.source_for(pack, sha, [source])['sha256'], sha)
            self.assertEqual(stage.source_for(pack, sha, [{**source,'sha256':sha}])['url'], source['url'])
            with self.assertRaises(ValueError):
                stage.source_for(pack, sha, [{**source,'replay_set_sha256':'0'*64}])

    def test_playback_folder_only_contains_verified_files_and_preserves_conflicts(self):
        with tempfile.TemporaryDirectory() as work, sqlite3.connect(':memory:') as con:
            source = Path(work) / 'raw'
            publication = Path(work) / 'library'
            (source/'replays').mkdir(parents=True)
            publication.mkdir()
            raw = b'MPQtest'
            key = hashlib.sha256(raw).hexdigest()
            name = key + '.SC2Replay'
            (source/'replays'/name).write_bytes(raw)
            (source/'replays'/'other.SC2Replay').write_bytes(b'MPQunverified')
            con.execute('CREATE TABLE game(id INTEGER, sha256 TEXT)')
            con.execute('INSERT INTO game VALUES(1,?)',(key,))
            self.assertEqual(report.verified_replays(source, publication, con), 1)
            self.assertEqual(list((publication/'replays').iterdir()),[publication/'replays'/name])
            self.assertEqual(report.verified_replays(source, publication, con), 1)
            (publication/'replays'/name).write_bytes(b'MPQunexpected')
            with self.assertRaises(ValueError):
                report.verified_replays(source, publication, con)
            self.assertEqual((publication/'replays'/name).read_bytes(),b'MPQunexpected')

    def test_hash_paths_keep_copies_and_never_extract_member_names(self):
        with tempfile.TemporaryDirectory() as out:
            folder = Path(out)
            archive = folder / 'event.zip'
            nested = io.BytesIO()
            with zipfile.ZipFile(nested, 'w') as z:
                z.writestr('../nested.SC2Replay', b'MPQok')
            with zipfile.ZipFile(archive, 'w') as z:
                z.writestr('../outside.SC2Replay', b'MPQok')
                z.writestr('metadata.txt', b'MPQbad')
                z.writestr('bad.SC2Replay', b'not MPQ')
                z.writestr('round.zip', nested.getvalue())
            source = dict(event='Final', url='https://example.org/pack', sha256=stage.digest(archive))
            archive.with_suffix('.json').write_text(json.dumps(source), 'utf-8')
            root = folder / 'research'
            with contextlib.redirect_stdout(io.StringIO()):
                stage.stage(folder, root)
            manifest = json.loads((root / 'manifest.jsonl').read_text('utf-8'))
            self.assertEqual(len(manifest['sources']), 2)
            self.assertEqual([p.stem for p in (root/'replays').iterdir()], [manifest['sha256']])
            self.assertFalse((folder/'outside.SC2Replay').exists())
            with self.assertRaises(ValueError):
                list(stage.members(archive, budget=[4, 1024]))
            archive.write_bytes(b'changed')
            with self.assertRaises(ValueError):
                stage.stage(folder, root)
            self.assertEqual(json.loads((root/'manifest.jsonl').read_text('utf-8')), manifest)

    def test_pack_index_requires_one_to_one_attribution_and_only_supplies_metadata(self):
        with tempfile.TemporaryDirectory() as out:
            for n, member in enumerate(('T/Clem vs Maru/G1.SC2Replay', '../untrusted.SC2Replay', None)):
                pack = Path(out) / f'{n}.zip'
                with zipfile.ZipFile(pack, 'w') as z:
                    z.writestr('abc.SC2Replay', b'MPQok')
                    mapping = {'abc.SC2Replay': member} if member else {}
                    z.writestr('processed_mapping.json', json.dumps(mapping))
                if n:
                    with self.assertRaises(ValueError):
                        stage.original_names(pack)
                else:
                    original = stage.original_names(pack)['abc.SC2Replay']
                    self.assertEqual(original, member)
                    self.assertEqual(database.label('Maru',[{'member':'abc.SC2Replay','original':original}]),
                                     ('Maru','event-path'))

    def test_archive_source_rejects_non_https_and_embedded_logins(self):
        for url in ('file:///secret', 'https://name:p@example.com', 'https:///missing-host'):
            with self.assertRaises(ValueError):
                stage.source_url(url)


class GuideTest(unittest.TestCase):
    def test_public_steps_leave_out_notes_and_capture_quantities(self):
        html = ('<li>Patch: 5.0.17</li><li>Published on: Nov 24, 2026</li>'
                '<tr><td>14</td><td>0:18</td><td><span class="Building">Pylon</span></td></tr>'
                '<tr><td>16</td><td>0:38</td><td><span class="Building">Gateway</span> x2</td></tr>'
                '<tr><td>30</td><td>2:20</td><td><span class="Unit">Stalker x2 (Chrono Boost)</span></td>'
                '<td>Private commentary</td></tr>')
        group, date, status, rows = guides.detail(html, 'PvZ')
        self.assertEqual((group, date, status), ('5.0.17', '2026-11-24', 'guide-only'))
        self.assertNotIn('commentary', str(rows))
        normalized = [database.normalize_step(x) for x in rows]
        self.assertEqual(normalized[1][-1], 2)
        self.assertEqual(normalized[2][-2:], ['Stalker (Chrono Boost)', 2])
        self.assertIsNone(database.guide_error(guide(race='PvZ'), normalized))
        for bad in (html.replace('5.0.17', '5.0.16'), html.replace('14</td>', '8</td>'),
                    html.replace('Nov 24', 'Sep 24'), html.replace('2026', '2014')):
            self.assertNotEqual(guides.detail(bad, 'PvZ')[2], 'guide-only')

    def test_rejects_wrong_eras_modes_and_races(self):
        self.assertIsNone(database.guide_error(guide(), plan()))
        for row in (guide('6 pool'), guide('8-worker start'), guide('Co-op'), guide('new 2v2'),
                    guide(race='PvZ'),guide(group='5.0.16'),guide(group=None),guide(day='2014-12-24'),
                    guide(group='5.0.11',day='2026-07-12')):
            self.assertIsNotNone(database.guide_error(row, plan()))
        for i,j,value in ((0,2,8), (2,1,1), (2,4,'Hercules'), (1,5,0), (0,1,720)):
            orders = plan()
            orders[i][j] = value
            self.assertIsNotNone(database.guide_error(guide(), orders))

    def test_same_sequence_and_two_credits(self):
        with tempfile.TemporaryDirectory() as out, contextlib.closing(db()) as dest:
            src = guides.open_db(Path(out)/'guide-index.sqlite3')
            for n in (1,2):
                src.execute('INSERT INTO guides VALUES (?,?,?,?,?,?,?,?,?,?)', (
                    n, 'TvZ', f'Guide {n}', 'Macro', f'{guides.SITE}/build/{n}/',
                    '5.0.17', '2026-11-24', 'guide-only', '2026-12-24', json.dumps(plan())))
            src.commit()
            src.close()
            with contextlib.redirect_stdout(io.StringIO()):
                database.plans(dest, Path(out))
            for table, count in (('guide',1), ('guide_step',3), ('guide_source',2)):
                self.assertEqual(dest.execute('SELECT count(*) FROM '+table).fetchone()[0],count)


class ResearchTest(unittest.TestCase):
    def test_eligibility_checked_again_after_parsing(self):
        data = recording()
        self.assertIsNone(database.game_error(data))
        self.assertEqual(database.game_error(dict(data,patch='5.0.16')), 'excluded-patch')
        data['players'][1]['startWorkers'] = 8
        self.assertEqual(database.game_error(data), 'non-12-start')
        self.assertEqual(database.label('IIll1', []), (None, 'unresolved'))
        self.assertEqual(database.label('sOs', [{'member':'Stats vs s0s.SC2Replay'}]), ('sOs','event-path'))
        self.assertEqual(database.label('Maru', [{'member':'MaruFan.SC2Replay'}]), ('Maru','handle-only'))

    def test_distinct_recordings_same_game_keep_two_sources_and_one_duel(self):
        with tempfile.TemporaryDirectory() as out, contextlib.closing(db()) as dest:
            folder = Path(out)
            (folder/'parsed-v3').mkdir()
            lines = []
            for ch in ('a', 'b'):
                record = recording(ch*64)
                key = record['sha256']
                url = f'https://example.org/{ch}'
                src = dict(member='Maru vs unknown', event='Event', url=url, source=url,pack_sha256=key)
                lines.append(json.dumps(dict(sha256=key,sources=[src])))
                content = gzip.compress(json.dumps(record).encode())
                (folder/'parsed-v3'/(key+'.json.gz')).write_bytes(content)
            (folder/'manifest.jsonl').write_text('\n'.join(lines), 'utf-8')
            with contextlib.redirect_stdout(io.StringIO()):
                database.replays(dest, folder, None)
                database.validate(dest)
            self.assertEqual(dest.execute('SELECT count(*) FROM game').fetchone()[0], 1)
            self.assertEqual(dest.execute('SELECT count(*) FROM provenance').fetchone()[0], 2)
            self.assertEqual(dest.execute('SELECT count(*) FROM named_tournament_examples').fetchone()[0], 1)
            self.assertEqual(dest.execute('SELECT start_s, timing FROM build_orders LIMIT 1').fetchone(),
                             (None,'completion-only'))

    def test_tournament_reference_uses_each_player_once_and_excludes_small_samples(self):
        class Fake:
            def execute(self, query):
                self_statement = 'WHERE s.identification'
                if self_statement not in query:
                    raise AssertionError('Need event-path corroboration')
                for i in range(24):
                    name = f'p{min(i,4)}'
                    yield '5.0.15','TvP',name,240,40+i,61,500,450
                    yield '5.0.15','TvZ',f'p{i%4}',240,40+i,61,500,450
                    if i < 19:
                        yield '5.0.15','TvT',name,240,40+i,61,500,450
        rows = report.benchmarks(Fake())
        self.assertEqual(list(rows), ['5.0.15/TvP'])
        self.assertEqual(rows['5.0.15/TvP'][0][:4], [240,24,5,[41,42,43]])
        self.assertNotIn('<',report.safe_json('</script>'))
        export = runpy.run_path(str(HERE/'export-references.py'))['build']
        with contextlib.closing(db()) as conn:
            conn.execute("INSERT INTO meta VALUES('sample', '10')")
            with self.assertRaises(ValueError):
                export(conn)

    def test_ladder_evaluation_is_blind_to_held_out_players(self):
        games = [dict(patch='5.0.15',seats=[{'group':0},{'group':i//2+1}]) for i in range(20)]
        games.append(dict(patch='5.0.16',seats=[{'group':103},{'group':104}]))
        patches, removed = evaluate.distinct_seats(dict(rows=games))
        self.assertEqual((len(patches['5.0.15']), removed), (10,1))
        self.assertNotIn('5.0.16',patches)
        with self.assertRaises(ValueError):
            evaluate.errors([{'group':3}], [{'group':3}])
        self.assertEqual(evaluate.predictions([{'mmr':4100}, {'mmr':4500}], [{'mmr':400}], ()), [4300])


if __name__ == '__main__':
    unittest.main()
