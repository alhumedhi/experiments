"""Print only the parts of scraped calendar text that mention dates in a given week.

Usage: python3 week_window.py 2026-11-30 cal/*.txt
Matches "Dec 1", "December 1", "Tue, Dec 1", "12/1", "12.1", "1 Dec", etc. for each of the 7 days.
"""
import sys, re, datetime

start = datetime.date.fromisoformat(sys.argv[1])
alts = []
for i in range(7):
    d = start + datetime.timedelta(days=i)
    mon_short = d.strftime('%b')          # Dec
    mon_long = d.strftime('%B')           # December
    alts += [
        rf'{mon_long}\.?\s*0?{d.day}\b', rf'{mon_short}\.?\s*0?{d.day}\b',
        rf'\b0?{d.month}[./-]0?{d.day}\b', rf'\b0?{d.day}\s*{mon_short}\b',
    ]
pat = re.compile('(' + '|'.join(alts) + ')', re.I)

for f in sys.argv[2:]:
    t = open(f, errors='ignore').read().replace('\n', ' | ')
    spans = []
    for m in pat.finditer(t):
        a, b = max(0, m.start() - 200), min(len(t), m.end() + 350)
        if spans and a <= spans[-1][1]:
            spans[-1][1] = b
        else:
            spans.append([a, b])
    if spans:
        print('=========', f.split('/')[-1])
        for a, b in spans:
            print('…', t[a:b])
