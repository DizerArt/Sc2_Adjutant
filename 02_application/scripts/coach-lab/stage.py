"""Verify tournament packs and stage only replay bytes under their SHA-256.
Known sources are listed in sources.json. A companion JSON can supply another event.
"""
import argparse
import collections
import hashlib
import io
import json
import os
import re
import zipfile
from pathlib import Path
from urllib.parse import urlparse

MiB = 1024 * 1024


def digest(path):
    h = hashlib.sha256()
    with path.open('rb') as stream:
        while chunk := stream.read(MiB):
            h.update(chunk)
    return h.hexdigest()


def source_url(value):
    url = urlparse(value)
    if url.scheme != 'https' or not url.netloc or url.username or url.password:
        raise ValueError('Expected a public HTTPS source')
    return value


def members(archive, parent='', budget=None):
    if budget is None:
        budget = [30000, 1500 * MiB]
    with zipfile.ZipFile(archive) as z:
        budget[0] -= len(z.infolist())
        budget[1] -= sum(i.file_size for i in z.infolist())
        if min(budget) < 0:
            raise ValueError('Replay archive exceeds extraction limit')
        for record in z.infolist():
            name = record.filename.replace('\\', '/')
            if record.is_dir() or '__MACOSX' in name or name.split('/')[-1].startswith('._'):
                continue
            if name.lower().endswith('.zip') and not parent and 0 < record.file_size <= 400 * MiB:
                yield from members(io.BytesIO(z.read(record)), name + '/', budget)
            if name.lower().endswith('.sc2replay') and 0 < record.file_size <= 8 * MiB:
                raw = z.read(record)
                if raw.startswith(b'MPQ'):
                    yield parent + name, raw


def original_names(pack):
    """Use SC2ReSet's published tournament paths for attribution, never extraction."""
    key = 'processed_mapping.json'
    with zipfile.ZipFile(pack) as z:
        if key not in z.namelist():
            return {}
        info = z.getinfo(key)
        if info.file_size > 8 * MiB:
            raise ValueError('Oversized source index')
        mapping = json.loads(z.read(info))
        entries = [n for n in z.namelist() if n.lower().endswith('.sc2replay')]
        if (not isinstance(mapping, dict) or set(mapping) != set(entries)
                or len(mapping) != len(entries) or len(set(mapping.values())) != len(mapping)):
            raise ValueError('Ambiguous archive index')
        paths = {}
        for member, value in mapping.items():
            name = value.replace('\\', '/')
            if (not name.lower().endswith('.sc2replay') or re.search(r'[\x00-\x1f]', name)
                    or len(name) > 600 or name.startswith('/') or '..' in name.split('/')):
                raise ValueError('Bad tournament path')
            paths[member.replace('\\', '/')] = name
        return paths


def source_for(pack, sha, sources):
    metadata = pack.with_suffix('.json')
    if metadata.is_file():
        desc = json.loads(metadata.read_text(encoding='utf-8-sig'))
    else:
        desc = next((entry for entry in sources if entry.get('sha256') == sha), None)
        if not desc:
            # Folders can be re-zipped with different timestamps. Verify all
            # member digests including multiplicity instead of trusting a name.
            hashes = sorted(hashlib.sha256(raw).hexdigest() for _, raw in members(pack))
            fingerprint = hashlib.sha256(''.join(hashes).encode('ascii')).hexdigest()
            source = next((s for s in sources if s.get('replays') == len(hashes)
                           and s.get('replay_set_sha256') == fingerprint), None)
            if not source:
                raise ValueError(f'Provide a source for {pack.name}')
            desc = dict(source, sha256=sha)
    source_url(desc['url'])
    if sha != desc['sha256'] or not desc['event']:
        raise ValueError('Invalid source or checksum: ' + pack.name)
    return desc


def stage(packs, root):
    root.mkdir(exist_ok=True, parents=True)
    files = root / 'replays'
    if files.is_symlink() or files.resolve().parent != root.resolve():
        raise ValueError('Unexpected replay folder')
    files.mkdir(exist_ok=True)
    index = collections.defaultdict(list)
    sources = json.loads(Path(__file__).with_name('sources.json').read_text('utf8'))
    for pack in sorted(packs.glob('*.zip')):
        sha = digest(pack)
        desc = source_for(pack, sha, sources)
        count = 0
        original = original_names(pack)
        for member, raw in members(pack):
            key = hashlib.sha256(raw).hexdigest()
            target = files / (key + '.SC2Replay')
            if target.is_symlink() or (target.exists() and digest(target) != key):
                raise ValueError('Unexpected file in staging folder')
            if not target.exists():
                with target.open('xb') as f:
                    f.write(raw)
            url = desc.get('members', {}).get(member, desc['url'])
            source_url(url)
            index[key].append(dict(event=desc['event'], url=url, source=desc['url'], pack_sha256=sha,
                                   member=re.sub(r'[\x00-\x1f]', '', member)[:600],
                                   original=original.get(member)))
            count += 1
        print(pack.name, count, flush=True)
    if not index:
        raise ValueError('No valid replay files')
    tmp = root / ('manifest.' + str(os.getpid()) + '.new')
    with tmp.open('x', encoding='utf-8') as f:
        for key in sorted(index):
            f.write(json.dumps({'sha256': key, 'sources': index[key]}, ensure_ascii=False) + '\n')
    os.replace(tmp, root / 'manifest.jsonl')
    print('Distinct replays', len(index), 'archive entries', sum(map(len, index.values())))


if __name__ == '__main__':
    cli = argparse.ArgumentParser(description=__doc__)
    cli.add_argument('packs', type=Path)
    cli.add_argument('output', type=Path)
    args = cli.parse_args()
    stage(args.packs, args.output)
