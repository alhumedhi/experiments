# Markdown import & export for Confluence

A Forge app that moves Markdown into and out of Confluence Cloud.

- **Import** a folder, a `.zip`, loose files or pasted text. Folders become page trees; images are
  attached; links between files become links between pages. Content is converted to native
  Confluence content (searchable and editable), not wrapped in a macro.
- **Export** a page with everything under it, or a whole space, to a `.zip` of Markdown files with
  images and working relative links.
- Every import is previewed before anything is created and can be undone afterwards.

It runs entirely in the browser through the Forge bridge as the current user. There are no backend
functions and no external network calls, so no customer data leaves Atlassian.

## What converts

| Markdown | Confluence |
| --- | --- |
| Headings, lists, tables, quotes, rules, emphasis | Native equivalents |
| Fenced code blocks | Code macro, with language |
| `- [ ]` / `- [x]` lists | Task lists |
| `> [!NOTE]`, `[!TIP]`, `[!IMPORTANT]`, `[!WARNING]`, `[!CAUTION]` | Info, tip, note and warning panels |
| `![](local.png)` | Attached image |
| `[text](other-file.md)`, `[text](folder/)` | Link to the imported page |
| `[text](#heading)` | Link to the heading |
| `[text](file.pdf)` | Attached file |
| Front matter `title:` or the first `# Heading` | Page title |
| `README.md` / `index.md` in a folder | Content of the folder's page |

Export reverses each of these. Macros with no Markdown equivalent keep their text and are listed
in the export summary.

## Develop

```bash
cd static/app
npm install
npm run dev      # opens in demo mode against an in-memory pretend space
npm test         # converter, planner, import/export tests
```

Outside Confluence (or with `?demo` in the URL) the app uses a mock client, so the whole interface
works without a site.

## Deploy to a Confluence site

Needs an Atlassian account, an API token and a (free) Confluence Cloud developer site.

```bash
npm install -g @forge/cli
forge login                 # email + API token
forge register              # writes your own app id into manifest.yml
npm run deploy              # builds the UI, then `forge deploy`
forge install               # choose Confluence and your site
```

Then open any space: the app is in the space sidebar under "Markdown import & export", and
"Export to Markdown" is in each page's ••• menu.

## Status

Verified: unit tests for conversion in both directions, planning, import, export and undo; the full
interface driven in a browser in demo mode (light, dark and phone width).

Not yet verified against a live Confluence site (needs a deployed install):

- the permission scopes in `manifest.yml` (`forge lint` needs a login),
- attachment upload and download through the Forge bridge,
- file download from inside the app's frame,
- how Confluence resolves heading-anchor links created from Markdown.

## Layout

```
manifest.yml                  Forge modules, permissions
static/app/src/lib/
  md2storage.ts               Markdown -> Confluence storage format
  storage2md.ts               Confluence storage format -> Markdown
  planner.ts                  files -> page tree with titles, links, attachments
  importer.ts / exporter.ts   run a plan / build the zip
  confluence.ts               REST client (Forge bridge) and demo mock
  files.ts                    folders, zips, drops, pasted text
static/app/src/App.tsx        interface
```
