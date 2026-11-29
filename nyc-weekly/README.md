# nyc-weekly

My own weekly NYC events digest, in the spirit of [Field Notes NYC](https://fieldnotesnyc.substack.com). It covers **Mon–Sun every week, weekends included**, with a focus on artist talks, workshops, readings and film screenings.

- `TASTE.md`: the vibe profile (learned from 66 Field Notes issues). Edit it to steer picks.
- `sources.txt`: venue calendars to check each week (her core venues plus new ones).
- `data/fieldnotes_venues.csv`: every venue she featured Apr 2025 – Nov 2026, with counts.
- `issues/YYYY-MM-DD.md`: one file per week, named for the Monday it starts.
- `email/YYYY-MM-DD.html` / `.txt`: the emailable copy of each issue.
- `scripts/`: the fetch + filter tools.

## Weekly procedure (what the scheduled run does)
1. `node scripts/fetch_pages.js sources.txt /tmp/cal` loads every calendar in headless Chromium and saves page text.
2. `python3 scripts/week_window.py <monday> /tmp/cal/*.txt` keeps only the text around that week's dates.
3. Web-search for one-offs the calendars miss: Partiful/Luma/Eventbrite NYC listings, Instagram-announced workshops, new small-press launches, gallery talks, film festivals, plus **at least 3 venues not yet in `sources.txt`**. Add the good ones to `sources.txt`.
4. Link every title to its event page: `python3 scripts/match_links.py issues/<monday>.md /tmp/cal` suggests a link per title (check any score under 0.8 by hand), written as `**[Title](url)**`.
5. Pick 25–40 events per `TASTE.md`, with a ★ on new sources and a weekend shortlist at the top. Never invent details: if a time or price isn't confirmed, write "check site".
6. Write `issues/<monday>.md`, then `python3 scripts/render_issue.py issues/<monday>.md my-week-nyc.html`.
7. Email version: `python3 scripts/email_issue.py issues/<monday>.md email/<monday>` writes a single-column, inline-styled, script-free `email/<monday>.html` plus `email/<monday>.txt`.
8. Publish that HTML to the same page every week: https://claude.ai/artifact/Tgfkzd7M5kVY5dJQomENgk
9. Commit and push to branch `claude/keen-wozniak-vcb0i4`.

Previous issues stay in `issues/` as the archive.
