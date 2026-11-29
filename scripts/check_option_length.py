#!/usr/bin/env python3
"""보기 길이 검사: 정답이 오답보다 눈에 띄게 길면 '긴 것만 눌러도 정답'이 된다.
쓰는 법: python3 scripts/check_option_length.py   (레포 루트에서)
검사 대상: promo/test.html 문제 은행(PBANK), data/tf-scenarios-*.json 의 mcOptions
기준: (1) 정답 길이가 제일 긴 오답의 1.3배를 넘으면 문제별 경고
      (2) 묶음 안에서 정답이 제일 긴 문제가 45%를 넘으면 묶음 경고 (찍기 확률은 33%)
경고가 하나라도 있으면 종료 코드 1."""
import json, re, sys, glob
RATIO, SHARE = 1.3, 0.45
groups = {}
s = open('promo/test.html', encoding='utf-8').read()
i = s.find('window.PBANK=') + len('window.PBANK=')
bank, _ = json.JSONDecoder().raw_decode(s[i:])
for k, v in bank.items():
    groups.setdefault('평가 ' + re.sub(r'\d+', '', k), []).append((k, [(o['t'], bool(o['ok'])) for o in v['o']]))
for f in sorted(glob.glob('data/tf-scenarios-*.json')):
    j = json.load(open(f, encoding='utf-8'))
    for sc in j['scenarios']:
        ops = [(o['text'], o.get('kind') == 'correct') for o in sc.get('mcOptions') or []]
        if ops: groups.setdefault('매일 퀴즈 ' + j.get('track', f), []).append((str(sc['tfDay']), ops))
fail = False
for g, items in groups.items():
    longest, flagged, n = 0, [], 0
    for k, ops in items:
        c = [t for t, ok in ops if ok]; w = [t for t, ok in ops if not ok]
        if len(c) != 1 or not w: continue
        n += 1; L, M = len(c[0]), max(map(len, w))
        if L > M: longest += 1
        if L > M * RATIO: flagged.append(k)
    share = longest / n if n else 0
    bad = share > SHARE or flagged
    fail = fail or bad
    print(('경고 ' if bad else '통과 ') + f'{g}: {n}문제, 정답이 제일 긴 문제 {longest}개({share:.0%}), 1.3배 넘는 문제 {len(flagged)}개' + (' → ' + ', '.join(flagged[:12]) + (' 외' if len(flagged) > 12 else '') if flagged else ''))
sys.exit(1 if fail else 0)
