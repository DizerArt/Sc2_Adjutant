"""Offline sanity check, never a shipped MMR predictor.

Compare a simple fixed regression to a median baseline on *other* players.
Keep one seat per player per evaluation. When the source is a single ladder
archive, remove its owner and other dominant accounts. The outcome, opponent
rating, personal names, account, date and map are never predictors.
"""
from collections import Counter, defaultdict
import json
import random
from statistics import median, mean, pstdev, quantiles
import sys

MACRO = ('bankSeconds', 'cap', 'workers', 'trained', 'firstWorker', 'supply', 'army', 'income', 'expansion', 'lost')
MODELS = {'median': (), 'apm': ('apm',), 'macro': MACRO, 'combined': ('apm', *MACRO)}


def distinct_seats(data):
    games = [g for g in data['rows'] if g['patch'] != '5.0.16']
    counts = Counter(s['group'] for g in games for s in g['seats'])
    dominant = {g for g,n in counts.items() if n >= max(10, len(games)*.1)}
    by_patch = defaultdict(dict)
    for game in games:
        # Keep at most one seat per game. Avoid pair leakage via the
        # counterpart in archives where both seats are infrequent.
        for seat in game['seats']:
            if seat['group'] not in dominant:
                by_patch[game['patch']].setdefault(seat['group'], seat)
                break
    return by_patch, len(dominant)


def solve(matrix):
    # Positive diagonal penalty keeps this tiny system nonsingular.
    for i, row in enumerate(matrix):
        pivot = row[i]
        if abs(pivot) < 1e-10:
            raise ValueError('Degenerate fit')
        for k in range(i,len(row)):
            row[k] /= pivot
        for j, other in enumerate(matrix):
            if i != j:
                factor = other[i]
                for k in range(i,len(row)):
                    other[k] -= factor*row[k]
    return [r[-1] for r in matrix]


def predictions(train, test, features):
    if not features:
        return [median(r['mmr'] for r in train)]*len(test)
    def values(row):
        return [row['x'][k] for k in features] + [int(row['race']==c) for c in ('T','P')]
    training = [values(r) for r in train]
    moments = [(mean(z), pstdev(z) or 1) for z in zip(*training)]
    def normalize(x):
        return [max(-3.,min(3.,(v-m)/s)) for v,(m,s) in zip(x,moments)]
    mu = mean(r['mmr'] for r in train)
    weights = []
    cols = list(zip(*(normalize(x) for x in training)))
    for i,col in enumerate(cols):
        matrix_row = [sum(a*b for a,b in zip(col,c)) + (20 if i==j else 0)
                      for j,c in enumerate(cols)]
        matrix_row.append(sum(v*(r['mmr']-mu) for v,r in zip(col,train)))
        weights.append(matrix_row)
    beta = solve(weights)
    return [mu + sum(v*w for v,w in zip(normalize(values(r)),beta)) for r in test]


def errors(train, test):
    if {r['group'] for r in train} & {r['group'] for r in test}:
        raise ValueError('Profiles must not overlap between fit and evaluation')
    return {name:[p-r['mmr'] for p,r in zip(predictions(train,test,features),test)]
            for name,features in MODELS.items()}


def summarize(data):
    result = {}
    for model, diffs in data.items():
        abs_errors = [abs(d) for d in diffs]
        result[model] = dict(mae=round(mean(abs_errors)), bias=round(mean(diffs)),
            median_ae=round(median(abs_errors)),p90=round(quantiles(abs_errors,n=10,method='inclusive')[-1]),
            within500=round(sum(x<=500 for x in abs_errors)/len(diffs),3))
    return result


def compare(data):
    patches, removed = distinct_seats(data)
    result = {'scanned':data['scanned'], 'excluded':data['excluded'], 'frequent_accounts_removed':removed,
              'eligible_games':len(data['rows']), 'cohorts':[]}
    for patch, players in sorted(patches.items()):
        seats = list(players.values())
        item = {'patch':patch,'players':len(players),'races':dict(Counter(s['race'] for s in seats))}
        result['cohorts'].append(item)
        if len(seats)<40:
            item['insufficient']=True
            continue
        band = quantiles([r['mmr'] for r in seats],n=10,method='inclusive')
        item['label_p10_p90'] = [round(band[0]),round(band[-1])]
        random.Random(1907).shuffle(seats)
        all_errors = defaultdict(list)
        for k in range(5):
            train = [r for i,r in enumerate(seats) if i%5 != k]
            test = seats[k::5]
            for m, v in errors(train,test).items():
                all_errors[m].extend(v)
        item['five_fold'] = summarize(all_errors)
    # A separate transfer test. Never include a test player in earlier training.
    if '5.0.15' in patches and '5.0.17' in patches:
        train = list(patches['5.0.15'].values())
        test = [v for k,v in patches['5.0.17'].items() if k not in patches['5.0.15']]
        if len(train)>=40 and len(test)>=15:
            result['unseen_5_0_17'] = dict(train=len(train),test=len(test),scores=summarize(errors(train,test)))
    return result


if __name__ == '__main__':
    print(json.dumps(compare(json.load(sys.stdin)),indent=2))
