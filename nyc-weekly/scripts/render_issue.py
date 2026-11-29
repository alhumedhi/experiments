"""Render issues/YYYY-MM-DD.md into a standalone HTML page (body content for an Artifact).

Usage: python3 render_issue.py issues/2026-11-30.md out.html
Expected markdown shape: "# title", intro lines, "## ✨ This weekend" bullets, "## <Day>" sections whose
events are: "<emoji> **Title** [★]" / "time | venue: address | price" / optional note line(s), and a
final "### Sources" section.
"""
import sys, re, html

src = open(sys.argv[1]).read()
esc = html.escape

def inline(s):
    s = esc(s)
    s = re.sub(r'\[(.+?)\]\((https?://[^)\s]+)\)', r'<a href="\2" target="_blank" rel="noopener">\1</a>', s)
    s = re.sub(r'\*\*(.+?)\*\*', r'<strong>\1</strong>', s)
    s = re.sub(r'\*(.+?)\*', r'<em>\1</em>', s)
    s = s.replace('\\', '')
    return s

def kind(emoji, title, note):
    t = (title + ' ' + note).lower()
    if emoji in ('🎷', '🎺', '🎶', '🪕', '🎵', '🎹', '🎻') or re.search(r'jazz|concert|chorus|quartet|orchestra|big band|octet', t): return 'music'
    if emoji in ('🛍️', '🎄', '🧺', '🏺', '🔥', '🍽️', '⛪') or re.search(r'market|pop-up|popup|flea|bazaar|craft fair|crafts at|boutique|studio sale', t): return 'fun'
    if re.search(r'workshop|printing|build the chair|drawing|writing club|collage', t): return 'workshop'
    if emoji in ('🎬', '🎞️', '📺') or re.search(r'screening|film|35mm', t): return 'film'
    if emoji in ('📖', '📚', '✍️') or re.search(r'reading|book|poet', t): return 'reading'
    if re.search(r'talk|conversation|symposium|lecture|q&a|tour|nerd nite', t): return 'talk'
    return 'more'

LABEL = {'fun': 'Pop-up', 'music': 'Music', 'film': 'Film', 'reading': 'Reading', 'talk': 'Talk', 'workshop': 'Workshop', 'more': 'More'}

title = re.search(r'^# (.+)$', src, re.M).group(1)
parts = re.split(r'^## ', src, flags=re.M)
intro = parts[0].split('\n', 1)[1].strip()
sources = ''
if '### ' in parts[-1]:
    parts[-1], sources = parts[-1].split('### ', 1)

intro_html = ''.join(f'<p>{inline(p)}</p>' for p in intro.split('\n\n') if p.strip())
weekend_html, days_html, nav = '', [], []
count = {'all': 0, 'new': 0}
for sec in parts[1:]:
    head, body = sec.split('\n', 1)
    body = body.replace('\n---', '').strip()
    if 'weekend' in head.lower():
        items = [inline(l[2:]) for l in body.split('\n') if l.startswith('- ')]
        weekend_html = '<ul class="wk">' + ''.join(f'<li>{i}</li>' for i in items) + '</ul>'
        continue
    day, _, sub = head.partition(' — ')
    did = day.split(',')[0].lower()
    nav.append(f'<a href="#{did}">{esc(day.split(",")[0][:3])}</a>')
    evs = []
    for block in re.split(r'\n\s*\n', body):
        lines = [l for l in block.strip().split('\n') if l.strip()]
        if not lines: continue
        m = re.match(r'^(\S+)\s+(.*)$', lines[0])
        emoji, rest = m.group(1), m.group(2)
        new = '★' in rest
        rest = rest.replace('★', '').strip()
        meta = lines[1] if len(lines) > 1 and '|' in lines[1] else ''
        note = ' '.join(lines[2:] if meta else lines[1:])
        k = kind(emoji, rest, note)
        arab = bool(re.search(r'arab|swana|palestin|morocc|leban|egypt|iraq|syria|tarneeb|maqam|oud|bouchra|strawberries|on a bright day|habibi|iran|levant|lebanese|azem|sulayman|near & afar|near &amp; afar', (rest + ' ' + note + ' ' + meta).lower()))
        count['all'] += 1; count['new'] += new
        metas = ''.join(f'<span>{inline(x.strip())}</span>' for x in meta.split('|')) if meta else ''
        evs.append(
            f'<article class="ev" data-k="{k}" data-new="{int(new)}" data-arab="{int(arab)}">'
            f'<div class="tag"><span class="em" aria-hidden="true">{emoji}</span>{LABEL[k]}'
            + ('<span class="star" title="New source">★ new</span>' if new else '') +
            f'</div><h3>{inline(rest)}</h3>'
            + (f'<div class="meta">{metas}</div>' if metas else '')
            + (f'<p class="note">{inline(note)}</p>' if note else '') + '</article>')
    days_html.append(
        f'<section class="day" id="{did}"><h2>{esc(day)}'
        + (f' <small>{esc(sub)}</small>' if sub else '') + '</h2>'
        f'<div class="evs">{"".join(evs)}</div></section>')

src_html = ''.join(f'<p>{inline(l)}</p>' for l in sources.split('\n')[1:] if l.strip())

page = open(__file__.replace('render_issue.py', 'issue_template.html')).read()
page = (page.replace('{{TITLE}}', esc(title)).replace('{{INTRO}}', intro_html)
        .replace('{{WEEKEND}}', weekend_html).replace('{{NAV}}', ''.join(nav))
        .replace('{{DAYS}}', ''.join(days_html)).replace('{{SOURCES}}', src_html)
        .replace('{{N}}', str(count['all'])).replace('{{NNEW}}', str(count['new'])))
open(sys.argv[2], 'w').write(page)
print('events', count)
