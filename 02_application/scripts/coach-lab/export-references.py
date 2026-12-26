"""Export small, non-identifying tournament summaries for the embedded coach."""
import argparse
import hashlib
import json
import sqlite3
import sys
from pathlib import Path

sys.dont_write_bytecode = True
sys.path.insert(0,str(Path(__file__).parent.resolve()))
from report import benchmarks


def build(db):
    if int(db.execute("SELECT value FROM meta WHERE field='sample'").fetchone()[0]):
        raise ValueError('Refusing to export sample data')
    refs = {}
    for key, records in sorted(benchmarks(db).items()):
        # Active workers, used supply and army investment from the exact patch
        # and orientation. Keep only the middle half, never individual player
        # names, account MMR or a labelled "correct" timing.
        rows = [[t, total, players, [w[0], w[2]], [used[0], used[2]], [army[0], army[2]]]
                for t,total,players,w,used,army,_ in records if t in (240,360,480)]
        if rows and not key.startswith('5.0.16/'):
            refs[key] = rows
    if not refs:
        raise ValueError('No eligible reference sets')
    digests = [x[0] for x in db.execute('SELECT sha256 FROM archive ORDER BY sha256')]
    return {'version':1, 'source_sha256':hashlib.sha256(''.join(digests).encode('ascii')).hexdigest(),
            'groups':refs}


def main():
    cli = argparse.ArgumentParser(description=__doc__)
    cli.add_argument('folder',type=Path)
    cli.add_argument('output',type=Path)
    cfg = cli.parse_args()
    db = sqlite3.connect((cfg.folder/'coach.sqlite3').resolve().as_uri()+'?mode=ro',uri=True)
    try:
        snapshot = build(db)
    finally:
        db.close()
    # One line per patch/matchup makes future additions straightforward to review.
    groups = snapshot.pop('groups')
    rows = (json.dumps(key) + ': ' + json.dumps(value, separators=(',',':')) for key,value in groups.items())
    result=json.dumps(snapshot)[:-1]+',\n "groups": {\n  '+',\n  '.join(rows)+'\n }}\n'
    if cfg.output.suffix!='.json' or cfg.output.is_symlink():
        raise ValueError('Expected a local JSON output path')
    cfg.output.write_text(result,encoding='utf8')
    print('Tournament groups',len(groups),'checkpoints',sum(map(len,groups.values())))


if __name__ == '__main__':
    main()
