"""Index public LotV guides. Persist only bibliographic fields and mechanical steps.
No logins, linked downloads, comment text, cookies or third-party assets.
"""
import argparse
import datetime as dt
import html
import json
import re
import sqlite3
import time
import urllib.error
import urllib.request
import urllib.robotparser
from pathlib import Path

SITE = 'https://lotv.spawningtool.com'
UA = 'SC2-Adjutant-Lab/1.0 (public LotV match and build research)'
PATCHES = {'5.0.17', '5.0.11', '4.11.0', '4.7.1', '4.0.0', '3.15.0', '3.8.0', 'Pre-3.8.0'}
EIGHT = re.compile(r'\b(?:8|eight)[ -]*(?:worker|scv|probe|drone)s?\s*(?:start|opening|patch)?\b|\b5\.0\.16\b', re.I)
ROW = re.compile(r'<tr\b[^>]*>(.*?)</tr>', re.S | re.I)
CELL = re.compile(r'<td\b[^>]*>(.*?)</td>', re.S | re.I)


def plain(text):
    return ' '.join(html.unescape(re.sub('<[^>]*>', ' ', text)).split())


def listing(body):
    pages = re.search(r'Page\s+(\d+)\s+of\s+(\d+)', body)
    if not pages:
        raise ValueError('Missing pagination on public guide listing')
    entries = []
    for row in ROW.findall(body):
        key = re.search(r'href="/build/(\d+)/"', row)
        cols = CELL.findall(row)
        if key and len(cols) > 3:
            matchup = plain(cols[2])
            if not re.fullmatch('[TPZ]v[TPZX]', matchup):
                continue
            title = plain(cols[1].split('</b>')[0])
            entries.append((int(key.group(1)), matchup, title[:110], plain(cols[3])[:64]))
    return tuple(map(int, pages.groups())), entries


def steps(body):
    result = []
    for i, row in enumerate(ROW.findall(body)):
        cols = CELL.findall(row)
        if len(cols) < 3:
            continue
        supply, stamp = map(plain, cols[:2])
        amount = int(supply) if re.fullmatch(r'\d{1,3}', supply) else None
        timestamp = re.fullmatch(r'(\d{1,2}):([0-5]\d)', stamp)
        seconds = int(timestamp[1]) * 60 + int(timestamp[2]) if timestamp else None
        if seconds is None and amount is None:
            continue
        # The fourth column is free-form author commentary. Never collect it.
        for item in re.finditer(r'<span class="(Unit|Building|Upgrade|Ability)">([^<]{1,80})</span>(?:\s*(?:x|×)\s*(\d{1,3}))?', cols[2]):
            name = plain(item[2])
            if not re.fullmatch(r"[\w .+/'():-]{1,64}", name):
                continue
            result.append((i, seconds, amount, item[1].lower(), name, int(item[3] or 1)))
    return result


def detail(body, title):
    patch = re.search(r'<li>Patch:\s*([^<]{1,25})</li>', body)
    bucket = plain(patch[1]) if patch else None
    date = re.search(r'<li>Published on:\s*([^<]{1,40})</li>', body)
    published = None
    if date:
        try:
            published = dt.datetime.strptime(plain(date[1]), '%b %d, %Y').date().isoformat()
        except ValueError:
            pass
    if bucket == '5.0.16' or EIGHT.search(title):
        return bucket, published, 'eight-worker', []
    if bucket not in PATCHES:
        return bucket, published, 'unknown-patch', []
    if not published or published < '2015-11-10':
        return bucket, published, 'unconfirmed-era', []
    if ('2026-06-22' <= published < '2026-10-07'
            or (published >= '2026-10-07') != (bucket == '5.0.17')):
        return bucket, published, 'ambiguous-era', []
    data = steps(body)
    if len(data) < 3:
        return bucket, published, 'insufficient-events', []
    # Published guides are not ground truth, even if the opening is plausible.
    supplies = [r[2] for r in data if r[2] is not None]
    if not supplies or supplies[0] < 12 or supplies[0] > 22 or any(n > 200 for n in supplies):
        return bucket, published, 'ambiguous-supply', []
    return bucket, published, 'guide-only', data


def open_db(path):
    db = sqlite3.connect(path)
    db.executescript("""
    CREATE TABLE IF NOT EXISTS pages(page INTEGER PRIMARY KEY, last_page INTEGER, fetched TEXT);
    CREATE TABLE IF NOT EXISTS guides(
      id INTEGER PRIMARY KEY, matchup TEXT, title TEXT, category TEXT, url TEXT UNIQUE,
      patch_bucket TEXT, published TEXT, status TEXT, retrieved TEXT, actions TEXT);
    """)
    return db


class Reader:
    def __init__(self, delay):
        self.delay = max(1.5, delay)
        self.last = 0
        self.rules = urllib.robotparser.RobotFileParser()
        self.rules.parse(self.fetch('/robots.txt').splitlines())

    def fetch(self, path):
        if not re.fullmatch(r'/robots\.txt|/build/(?:\?p=\d+|\d+/)?', path):
            raise ValueError('Unsupported public path')
        url = SITE + path
        if path != '/robots.txt' and not self.rules.can_fetch(UA, url):
            raise PermissionError('Site robots policy does not allow this listing')
        for attempt in range(3):
            time.sleep(max(0, self.last + self.delay - time.monotonic()))
            try:
                with urllib.request.urlopen(urllib.request.Request(url, headers={'User-Agent': UA}), timeout=30) as f:
                    if f.geturl().split('/')[2] != 'lotv.spawningtool.com':
                        raise ValueError('Unexpected public host')
                    raw = f.read(2_000_001)
                    if len(raw) > 2_000_000:
                        raise ValueError('Oversize page')
                    return raw.decode('utf-8')
            except urllib.error.HTTPError as error:
                if error.code < 500 or attempt == 2:
                    raise
            except (TimeoutError, urllib.error.URLError):
                if attempt == 2:
                    raise
            finally:
                self.last = time.monotonic()
            time.sleep(10 * (attempt + 1))


def now():
    return dt.datetime.now(dt.timezone.utc).isoformat(timespec='seconds')


def collect(folder, limit, delay):
    folder.mkdir(exist_ok=True, parents=True)
    conn = open_db(folder / 'guide-index.sqlite3')
    read = Reader(delay)
    page, last = 1, 1
    while page <= last:
        known = conn.execute('select last_page from pages where page=?', (page,)).fetchone()
        if known:
            last = known[0]
        else:
            (current, last), rows = listing(read.fetch('/build/' + (f'?p={page}' if page > 1 else '')))
            if current != page or last > 1000:
                raise ValueError('Unexpected pagination')
            with conn:
                conn.executemany('INSERT OR IGNORE INTO guides(id, matchup, title, category, url) VALUES(?,?,?,?,?)',
                                 ((*r, f'{SITE}/build/{r[0]}/') for r in rows))
                conn.execute('INSERT INTO pages VALUES (?,?,?)', (page, last, now()))
            if page == 1 or page % 20 == 0:
                print('Indexed', page, 'of', last, flush=True)
        page += 1
    count = 0
    queue = conn.execute("""SELECT id,title FROM guides WHERE status IS NULL ORDER BY
                             CASE WHEN id>=205000 THEN 0 ELSE 1 END, id DESC""").fetchall()
    for gid, title in queue:
        if limit is not None and count >= limit:
            break
        if EIGHT.search(title):
            patch, date, status, events = None, None, 'eight-worker', []
        else:
            try:
                body = read.fetch(f'/build/{gid}/')
                patch, date, status, events = detail(body, title)
            except urllib.error.HTTPError as error:
                if error.code not in (404, 410):
                    raise
                patch, date, status, events = None, None, 'unavailable', []
        with conn:
            conn.execute('UPDATE guides SET patch_bucket=?,published=?,status=?,retrieved=?,actions=? WHERE id=?',
                         (patch, date, status, now(), json.dumps(events, ensure_ascii=False), gid))
        count += 1
        if count % 100 == 0:
            print('Checked guides', count, 'of', len(queue), flush=True)
    print(conn.execute('SELECT status,COUNT(*) FROM guides GROUP BY status').fetchall())
    conn.close()


if __name__ == '__main__':
    cli = argparse.ArgumentParser(description=__doc__)
    cli.add_argument('folder', type=Path)
    cli.add_argument('--limit', type=int)
    cli.add_argument('--delay', type=float, default=2)
    args = cli.parse_args()
    collect(args.folder, args.limit, args.delay)
