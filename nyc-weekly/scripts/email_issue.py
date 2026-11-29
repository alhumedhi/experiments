"""Turn issues/YYYY-MM-DD.md into an email-friendly HTML file plus a plain-text copy.

Usage: python3 scripts/email_issue.py issues/2026-11-30.md email/2026-11-30
Writes email/2026-11-30.html and email/2026-11-30.txt.

Email HTML rules: one column (600px table), inline styles only, no <style>, no scripts, no web fonts.
Each pick: linked title, then one line each for time, venue and price, then the note.
Reads the same markdown shape as render_issue.py.
"""
import sys, re, html, os

src_path, out_base = sys.argv[1], sys.argv[2]
src = open(src_path).read()
esc = html.escape

INK, MUTED, PINK, LINE, PAPER = '#1D2433', '#5B6372', '#D6336C', '#D9DCD6', '#F4F5F1'
BASEFONT = "font-family:Helvetica,Arial,sans-serif;"
FONT = ''  # font is set once on the container cell and inherited


def inline(s, link_style=f'color:{INK};'):
    s = esc(s)
    s = re.sub(r'\[(.+?)\]\((https?://[^)\s]+)\)', rf'<a href="\2" style="{link_style}">\1</a>', s)
    s = re.sub(r'\*\*(.+?)\*\*', r'<strong>\1</strong>', s)
    s = re.sub(r'\*(.+?)\*', r'<em>\1</em>', s)
    return s.replace('\\', '')


def plain(s):
    s = re.sub(r'\[(.+?)\]\((https?://[^)\s]+)\)', r'\1', s)
    return re.sub(r'[*\\]', '', s)


title = re.search(r'^# (.+)$', src, re.M).group(1)
parts = re.split(r'^## ', src, flags=re.M)
intro = parts[0].split('\n', 1)[1].strip()
sources = ''
if '### ' in parts[-1]:
    parts[-1], sources = parts[-1].split('### ', 1)

H, T = [], []  # html chunks, text lines
H.append(f'<h1 style="{FONT}margin:0 0 12px;font-size:28px;line-height:1.15;color:{INK};">{esc(title)}</h1>')
T += [title.upper(), '=' * len(title), '']
for p in intro.split('\n\n'):
    if p.strip():
        H.append(f'<p style="{FONT}margin:0 0 12px;font-size:15px;line-height:1.5;color:{INK};">{inline(p)}</p>')
        T += [plain(p), '']

count = 0
for sec in parts[1:]:
    head, body = sec.split('\n', 1)
    body = body.replace('\n---', '').strip()
    if 'weekend' in head.lower():
        items = [l[2:] for l in body.split('\n') if l.startswith('- ')]
        lis = ''.join(f'<li style="margin:0 0 6px;">{inline(i)}</li>' for i in items)
        H.append(f'<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin:8px 0 8px;background:#FBE3EC;border-radius:4px;"><tr><td style="padding:14px 16px;{FONT}font-size:15px;line-height:1.5;color:{INK};">'
                 f'<div style="font-weight:800;font-size:18px;color:{PINK};margin:0 0 6px;">This weekend</div>'
                 f'<ul style="margin:0;padding-left:18px;">{lis}</ul></td></tr></table>')
        T += ['THIS WEEKEND', *[f'- {plain(i)}' for i in items], '']
        continue
    H.append(f'<h2 style="{FONT}margin:28px 0 4px;padding-bottom:6px;border-bottom:2px solid {INK};font-size:21px;color:{INK};">{esc(head)}</h2>')
    T += ['', head.upper(), '-' * len(head)]
    for block in re.split(r'\n\s*\n', body):
        lines = [l for l in block.strip().split('\n') if l.strip()]
        if not lines:
            continue
        m = re.match(r'^(\S+)\s+(.*)$', lines[0])
        emoji, rest = m.group(1), m.group(2)
        new = '★' in rest
        rest = rest.replace('★', '').strip()
        meta = lines[1] if len(lines) > 1 and '|' in lines[1] else ''
        note = ' '.join(lines[2:] if meta else lines[1:])
        fields = [x.strip() for x in meta.split('|')] if meta else []
        # Pad to time / venue / price. A meta line with only two fields has no time; keep it honest.
        if len(fields) == 2:
            fields = ['see title'] + fields
        while len(fields) < 3:
            fields.append('check site')
        time_, venue, price = fields[0], fields[1], ' | '.join(fields[2:])
        url = re.search(r'\]\((https?://[^)\s]+)\)', rest)
        count += 1
        star = f' <span style="color:{PINK};font-size:12px;">★ new</span>' if new else ''
        row = lambda label, val: (f'<div style="font-size:14px;color:{MUTED};">'
                                  f'<b style="color:{INK};">{label}:</b> {inline(val)}</div>')
        H.append(f'<div style="border-bottom:1px solid {LINE};padding:12px 0;">'
                 f'<div style="{FONT}font-size:17px;line-height:1.3;font-weight:600;color:{INK};margin:0 0 4px;">{emoji} {inline(rest)}{star}</div>'
                 + row('Time', time_) + row('Venue', venue) + row('Price', price)
                 + (f'<div style="{FONT}font-size:14px;line-height:1.5;color:{INK};margin-top:6px;">{inline(note)}</div>' if note else '')
                 + '</div>')
        T += ['', f'{plain(rest)}{" (new)" if new else ""}', f'  Time:  {plain(time_)}', f'  Venue: {plain(venue)}', f'  Price: {plain(price)}']
        if url:
            T.append(f'  Link:  {url.group(1)}')
        if note:
            T.append(f'  {plain(note)}')

if sources.strip():
    H.append(f'<div style="{FONT}margin-top:32px;padding-top:12px;border-top:2px solid {INK};font-size:13px;line-height:1.5;color:{MUTED};">'
             + ''.join(f'<p style="margin:0 0 8px;">{inline(l)}</p>' for l in sources.split('\n')[1:] if l.strip()) + '</div>')
    T += ['', '---', *[plain(l) for l in sources.split('\n') if l.strip()]]

doc = (f'<!DOCTYPE html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">'
       f'<title>{esc(title)}</title></head>'
       f'<body style="margin:0;padding:0;background:{PAPER};">'
       f'<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:{PAPER};"><tr><td align="center" style="padding:24px 12px;">'
       f'<table role="presentation" width="600" cellpadding="0" cellspacing="0" style="width:100%;max-width:600px;background:#FFFFFF;"><tr><td style="padding:24px 22px;{BASEFONT}color:{INK};">'
       + ''.join(H) +
       '</td></tr></table></td></tr></table></body></html>')

os.makedirs(os.path.dirname(out_base) or '.', exist_ok=True)
open(out_base + '.html', 'w').write(doc)
open(out_base + '.txt', 'w').write('\n'.join(T).strip() + '\n')
print('picks', count, '->', out_base + '.html', out_base + '.txt')
