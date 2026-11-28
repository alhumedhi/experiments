"""Suggest an event-page link for each event title in an issue, using links saved by fetch_pages.js.

Usage: python3 match_links.py issues/2026-11-30.md <caldir>
Prints: score | title | best link. Review, then put links into the issue as **[Title](url)**.
"""
import sys, re, json, glob

STOP = set('the a an and of with in on at for to by from new york film screening reading book launch talk q&a'.split())

def toks(s):
    return {w for w in re.findall(r'[a-z0-9]+', s.lower()) if len(w) > 2 and w not in STOP}

links = []
for f in glob.glob(sys.argv[2] + '/*.links.json'):
    d = json.load(open(f))
    for l in d['links']:
        links.append((l['text'] + ' ' + l['ctx'], l['href'], d['page']))

for line in open(sys.argv[1]):
    m = re.match(r'^\S+\s+\*\*(.+?)\*\*', line)
    if not m or '](' in m.group(1):
        continue
    title = re.sub(r'[*\\]', '', m.group(1))
    tt = toks(title)
    best = (0, '', '')
    for text, href, page in links:
        if href.rstrip('/') == page.rstrip('/') or re.search(r'(instagram|facebook|twitter|mailto|/cart|/login|/donate|/membership)', href):
            continue
        sc = len(tt & toks(text)) / max(1, len(tt))
        if sc > best[0]:
            best = (sc, href, page)
    print(f'{best[0]:.2f} | {title} | {best[1]}')
