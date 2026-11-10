import { describe, expect, it } from 'vitest';
import { markdownToStorage, splitFrontMatter, firstHeading } from './md2storage';
import { buildPlan, flatten, type SourceFile } from './planner';
import { storageToMarkdown } from './storage2md';
import { mockClient } from './confluence';
import { runImport, undoImport } from './importer';
import { runExport, safeName } from './exporter';
import JSZip from 'jszip';

const ctx = (over: Partial<Parameters<typeof markdownToStorage>[1]> = {}) => ({
  filePath: 'docs/guide.md',
  pageTitleFor: () => undefined,
  hasAsset: () => false,
  ...over,
});
const file = (path: string, text = ''): SourceFile => ({ path, blob: new Blob([text]), text });
const exportCtx = { linkToPage: () => undefined, attachmentPath: (f: string) => `attachments/${f}` };

/** Storage format must be well-formed XML or Confluence rejects the page. */
function assertWellFormed(storage: string) {
  const xml = `<root xmlns:ac="ac" xmlns:ri="ri">${storage}</root>`;
  const doc = new DOMParser().parseFromString(xml, 'application/xml');
  expect(doc.querySelector('parsererror')?.textContent ?? '').toBe('');
}

describe('markdown -> storage', () => {
  it('converts the basics to native, well-formed content', () => {
    const md = [
      '# Title', '', 'Some **bold**, *em*, ~~gone~~ and `code` & <tags>.', '',
      '- one', '  - nested', '- two', '', '1. first', '2. second', '',
      '| A | B |', '|---|--:|', '| 1 | 2 |', '', '---', '', 'line one  ', 'line two', '', '<div>raw html</div>',
    ].join('\n');
    const { storage } = markdownToStorage(md, ctx());
    assertWellFormed(storage);
    expect(storage).toContain('<h1>Title</h1>');
    expect(storage).toContain('<strong>bold</strong>');
    expect(storage).toContain('<s>gone</s>');
    expect(storage).toContain('&amp; &lt;tags&gt;');
    expect(storage).toMatch(/<ul>\s*<li>one\s*<ul>\s*<li>nested/);
    expect(storage).toContain('<table>');
    expect(storage).toContain('<hr />');
    expect(storage).toContain('<br />');
    expect(storage).toContain('&lt;div&gt;raw html&lt;/div&gt;');
  });

  it('turns fenced code into the code macro, preserving content exactly', () => {
    const { storage } = markdownToStorage('```ts\nconst a = "<b>" && x[0]]]>y;\n```', ctx());
    assertWellFormed(storage);
    expect(storage).toContain('<ac:parameter ac:name="language">typescript</ac:parameter>');
    const doc = new DOMParser().parseFromString(`<r xmlns:ac="ac">${storage}</r>`, 'application/xml');
    expect(doc.documentElement.textContent).toContain('const a = "<b>" && x[0]]]>y;');
  });

  it('attaches local images and keeps remote ones as URLs', () => {
    const md = '![Diagram](./img/flow%20chart.png) ![Logo](https://example.com/l.png) ![Gone](nope.png)';
    const res = markdownToStorage(md, ctx({ hasAsset: (p) => p === 'docs/img/flow chart.png' }));
    assertWellFormed(res.storage);
    expect(res.storage).toContain('<ac:image ac:alt="Diagram"><ri:attachment ri:filename="flow chart.png" /></ac:image>');
    expect(res.storage).toContain('<ri:url ri:value="https://example.com/l.png" />');
    expect([...res.attachments]).toEqual([['docs/img/flow chart.png', 'flow chart.png']]);
    expect(res.warnings).toEqual(['Image not found: nope.png']);
  });

  it('gives same-named images from different folders distinct attachment names', () => {
    const res = markdownToStorage('![a](a/pic.png) ![b](b/pic.png)', ctx({ filePath: 'x.md', hasAsset: () => true }));
    expect([...res.attachments.values()]).toEqual(['pic.png', 'pic-2.png']);
  });

  it('resolves links between files, to folders, to anchors and to attachments', () => {
    const titles: Record<string, string> = { 'docs/setup.md': 'Setup', 'docs/api/README.md': 'API' };
    const md = [
      '# Guide', '## Deep Dive!', '',
      '[setup](setup.md#install) [up](../docs/setup.md) [api](api/) [jump](#deep-dive) [spec](spec.pdf) [ext](https://a.b/c?d=1&e=2) [lost](missing.md)',
    ].join('\n');
    const res = markdownToStorage(md, ctx({ pageTitleFor: (p) => titles[p], hasAsset: (p) => p === 'docs/spec.pdf' }));
    assertWellFormed(res.storage);
    expect(res.storage).toContain('<ac:link><ri:page ri:content-title="Setup" /><ac:link-body>setup</ac:link-body></ac:link>');
    expect(res.storage).toContain('<ri:page ri:content-title="API" /><ac:link-body>api');
    expect(res.storage).toContain('<ac:link ac:anchor="Deep Dive!"><ac:link-body>jump');
    expect(res.storage).toContain('<ri:attachment ri:filename="spec.pdf" /><ac:link-body>spec');
    expect(res.storage).toContain('<a href="https://a.b/c?d=1&amp;e=2">ext</a>');
    expect(res.storage).toContain('lost');
    expect(res.warnings).toEqual(['Link target not found: missing.md']);
  });

  it('maps task lists and GitHub alerts to Confluence tasks and panels', () => {
    const md = '- [x] done\n- [ ] todo **soon**\n\nBetween\n\n- [ ] mixed\n- plain\n\n> [!WARNING]\n> Careful *now*\n\n> just a quote';
    const { storage } = markdownToStorage(md, ctx());
    assertWellFormed(storage);
    expect(storage).toContain('<ac:task><ac:task-status>complete</ac:task-status><ac:task-body>done</ac:task-body>');
    expect(storage).toContain('<ac:task-status>incomplete</ac:task-status><ac:task-body>todo <strong>soon</strong>');
    expect(storage).toContain('<li>[ ] mixed</li>');
    expect(storage).toContain('<ac:structured-macro ac:name="warning"><ac:rich-text-body>');
    expect(storage).not.toContain('[!WARNING]');
    expect(storage).toContain('<blockquote>');
  });

  it('reads front matter and the first heading', () => {
    expect(splitFrontMatter('---\ntitle: "Hello"\ntags: [a]\n---\n# Body')).toEqual({ title: 'Hello', body: '# Body' });
    expect(splitFrontMatter('no front matter').title).toBeUndefined();
    expect(firstHeading('intro\n\n# The `real` title\n\n# Second')).toBe('The real title');
    const { storage } = markdownToStorage('# T\n\ntext\n\n# Other', ctx(), { stripFirstHeading: true });
    expect(storage).not.toContain('<h1>T</h1>');
    expect(storage).toContain('<h1>Other</h1>');
  });
});

describe('import plan', () => {
  const files = [
    file('handbook/README.md', '# Team Handbook\n\nSee [setup](guides/01-setup.md) and ![logo](assets/logo.png)'),
    file('handbook/guides/01-setup.md', 'No heading here. Back to [home](../README.md).'),
    file('handbook/guides/02-deploy.md', '---\ntitle: Deploying\n---\n# Ignored heading\n\n![d](../assets/logo.png)'),
    file('handbook/guides/deep/notes.md', '# Notes'),
    file('handbook/assets/logo.png'),
    file('handbook/assets/unused.psd'),
    file('handbook/.git/config'),
    file('handbook/empty/readme.txt'),
  ];

  it('mirrors the folder tree with titles, links and attachments resolved', () => {
    const plan = buildPlan(files);
    expect(plan.roots.map((p) => p.title)).toEqual(['Team Handbook']);
    const root = plan.roots[0];
    expect(root.storage).not.toContain('<h1>');
    expect(root.storage).toContain('ri:content-title="Setup"');
    expect(root.attachments.map((a) => a.filename)).toEqual(['logo.png']);
    const guides = root.children[0];
    expect(guides.title).toBe('Guides');
    expect(guides.storage).toContain('ac:name="children"');
    expect(guides.children.map((p) => p.title)).toEqual(['Setup', 'Deploying', 'Deep']);
    expect(guides.children[0].storage).toContain('ri:content-title="Team Handbook"');
    expect(guides.children[1].storage).toContain('<h1>Ignored heading</h1>');
    expect(guides.children[2].children.map((p) => p.title)).toEqual(['Notes']);
    expect(plan.pageCount).toBe(6);
    expect(plan.attachmentCount).toBe(2);
    expect(plan.ignored).toEqual(['handbook/assets/unused.psd', 'handbook/empty/readme.txt']);
    expect(flatten(plan.roots).map((s) => s.depth)).toEqual([0, 1, 2, 2, 2, 3]);
  });

  it('never produces duplicate titles, within the import or against the space', () => {
    const plan = buildPlan(
      [file('a/intro.md', '# Intro'), file('b/intro.md', '# Intro'), file('setup.md', '# Setup'), file('link.md', '[x](b/intro.md)')],
      { existingTitles: ['setup', 'A'] },
    );
    const titles = flatten(plan.roots).map((s) => s.page.title);
    expect(new Set(titles.map((t) => t.toLowerCase())).size).toBe(titles.length);
    expect(titles).toContain('Setup (2)');
    expect(titles).toContain('A (2)');
    expect(titles).toContain('Intro (2)');
    const link = flatten(plan.roots).find((s) => s.page.title === 'Link')!.page;
    expect(link.storage).toContain('ri:content-title="Intro (2)"');
  });

  it('handles loose files and a single pasted page', () => {
    const plan = buildPlan([file('Pasted page.md', '# My pasted doc\n\nhello')]);
    expect(plan.roots.map((p) => p.title)).toEqual(['My pasted doc']);
    expect(buildPlan([]).pageCount).toBe(0);
  });
});

describe('storage -> markdown', () => {
  it('converts Confluence content, macros, tasks, tables and links', () => {
    const storage =
      '<h2>Plan</h2><p>See <ac:link ac:anchor="Deep Dive"><ri:page ri:content-title="Other page" /><ac:link-body>this</ac:link-body></ac:link> ' +
      'and <ac:link><ri:page ri:content-title="Unknown" /></ac:link>.</p>' +
      '<ac:image ac:alt="Shot"><ri:attachment ri:filename="my shot.png" /></ac:image>' +
      '<ac:structured-macro ac:name="code"><ac:parameter ac:name="language">python</ac:parameter><ac:plain-text-body><![CDATA[if a < b and c > d:\n    print("&")]]></ac:plain-text-body></ac:structured-macro>' +
      '<ac:structured-macro ac:name="warning"><ac:parameter ac:name="title">Heads up</ac:parameter><ac:rich-text-body><p>Be <strong>careful</strong></p></ac:rich-text-body></ac:structured-macro>' +
      '<ac:task-list><ac:task><ac:task-id>1</ac:task-id><ac:task-status>complete</ac:task-status><ac:task-body>Ship</ac:task-body></ac:task><ac:task><ac:task-status>incomplete</ac:task-status><ac:task-body>Rest</ac:task-body></ac:task></ac:task-list>' +
      '<table><colgroup><col /></colgroup><tbody><tr><th><p>Name</p></th><th><p>Role</p></th></tr><tr><td><p>Ada</p></td><td><p>Eng</p><p>Lead</p></td></tr></tbody></table>' +
      '<ac:structured-macro ac:name="toc" /><ac:structured-macro ac:name="jira"><ac:parameter ac:name="key">X-1</ac:parameter></ac:structured-macro><p>After</p>';
    const out = storageToMarkdown(storage, {
      linkToPage: (t) => (t === 'Other page' ? '../Other page.md' : undefined),
      attachmentPath: (f) => `attachments/${f}`,
    });
    expect(out.markdown).toContain('## Plan');
    expect(out.markdown).toContain('[this](../Other%20page.md#deep-dive)');
    expect(out.markdown).toContain('and Unknown.');
    expect(out.markdown).toContain('![Shot](attachments/my%20shot.png)');
    expect(out.markdown).toContain('```python\nif a < b and c > d:\n    print("&")\n```');
    expect(out.markdown).toContain('> [!WARNING]\n> **Heads up**\n>\n> Be **careful**');
    expect(out.markdown).toContain('- [x] Ship\n- [ ] Rest');
    expect(out.markdown).toMatch(/\| Name \| Role \|\n\| --- \| --- \|\n\| Ada \| Eng<br>Lead \|/);
    expect(out.markdown).toContain('After');
    expect(out.attachments).toEqual(['my shot.png']);
    expect(out.unsupported).toEqual(['jira']);
  });

  it('round-trips a document through storage and back', () => {
    const md = '## Section\n\nText with **bold** and a [link](https://example.com).\n\n- [x] a\n- [ ] b\n\n```bash\nls -la\n```\n\n> [!NOTE]\n> Remember\n\n| A | B |\n| --- | --- |\n| 1 | 2 |';
    const { storage } = markdownToStorage(md, ctx());
    expect(storageToMarkdown(storage, exportCtx).markdown).toBe(md);
  });
});

describe('import and export against the mock site', () => {
  it('imports a tree, exports it back, and undoes it', async () => {
    const client = mockClient();
    const { space } = await client.context();
    const plan = buildPlan([
      file('kb/README.md', '# Knowledge base\n\n[Start](start.md) ![i](i.png)'),
      file('kb/start.md', '# Start here\n\nBack [home](README.md)'),
      file('kb/i.png', 'PNG'),
    ]);
    const seen: number[] = [];
    const result = await runImport(client, plan, { spaceId: space!.id, onProgress: (p) => seen.push(p.done) });
    expect(result.failures).toEqual([]);
    expect(result.created.map((p) => p.title)).toEqual(['Knowledge base', 'Start here']);
    expect(result.attachmentsUploaded).toBe(1);
    expect(seen[seen.length - 1]).toBe(3);

    const exported = await runExport(client, { spaceId: space!.id, rootPageId: result.roots[0].id, includeAttachments: true, onProgress: () => {} });
    expect(exported.pageCount).toBe(2);
    expect(exported.attachmentCount).toBe(1);
    const zip = await JSZip.loadAsync(exported.zip);
    expect(Object.keys(zip.files).filter((f) => !zip.files[f].dir).sort()).toEqual([
      'Knowledge base/README.md', 'Knowledge base/Start here.md', 'Knowledge base/attachments/i.png',
    ]);
    expect(await zip.file('Knowledge base/README.md')!.async('string')).toBe(
      '# Knowledge base\n\n[Start](Start%20here.md) ![i](attachments/i.png)\n',
    );
    expect(await zip.file('Knowledge base/Start here.md')!.async('string')).toContain('[home](README.md)');

    expect(await undoImport(client, result.created)).toBe(2);
    await expect(client.getPage(result.roots[0].id)).rejects.toThrow();
  });

  it('reports a failed page and skips its children instead of stopping', async () => {
    const client = mockClient();
    const { space } = await client.context();
    const plan = buildPlan([file('Team handbook/README.md', 'x'), file('Team handbook/child.md', 'y'), file('ok.md', 'z')]);
    const result = await runImport(client, plan, { spaceId: space!.id, onProgress: () => {} });
    expect(result.created.map((p) => p.title)).toEqual(['Ok']);
    expect(result.failures.map((f) => f.title)).toEqual(['Team handbook', 'Child']);
  });

  it('makes filenames safe', () => {
    expect(safeName('A/B: "what?" <x>. ')).toBe('A B what x');
    expect(safeName('///')).toBe('Untitled');
  });
});
