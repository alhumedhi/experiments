/**
 * Markdown -> Confluence storage format (XHTML).
 *
 * The output is native Confluence content (headings, tables, code macros, task
 * lists, info panels, page links, attached images), not a macro wrapping raw
 * Markdown, so it is searchable and editable like any other page.
 */
import MarkdownIt from 'markdown-it';
import type Token from 'markdown-it/lib/token.mjs';
import { basename, isExternal, isMarkdown, resolveFrom } from './paths';

export interface ConvertContext {
  /** Tree path of the file being converted, e.g. "guide/setup.md". */
  filePath: string;
  /** Final page title for a Markdown file in this import, by tree path. */
  pageTitleFor(path: string): string | undefined;
  /** Whether a non-Markdown file exists in this import, by tree path. */
  hasAsset(path: string): boolean;
}

export interface ConvertResult {
  storage: string;
  /** Assets to attach to the page: tree path -> attachment filename. */
  attachments: Map<string, string>;
  warnings: string[];
}

export interface FrontMatter {
  title?: string;
  body: string;
}

const ALERTS: Record<string, string> = {
  NOTE: 'info',
  TIP: 'tip',
  IMPORTANT: 'note',
  WARNING: 'warning',
  CAUTION: 'warning',
};

const LANGUAGE_ALIASES: Record<string, string> = {
  js: 'javascript',
  jsx: 'javascript',
  ts: 'typescript',
  tsx: 'typescript',
  sh: 'bash',
  shell: 'bash',
  zsh: 'bash',
  yml: 'yaml',
  py: 'python',
  rb: 'ruby',
  'c++': 'cpp',
  'c#': 'csharp',
  cs: 'csharp',
  golang: 'go',
  kt: 'kotlin',
  rs: 'rust',
  md: 'text',
  plaintext: 'text',
  txt: 'text',
};

export function escapeXml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function cdata(s: string): string {
  return `<![CDATA[${s.replace(/]]>/g, ']]]]><![CDATA[>')}]]>`;
}

/** Split leading YAML front matter off a Markdown document. */
export function splitFrontMatter(source: string): FrontMatter {
  const text = source.replace(/^﻿/, '');
  const m = /^---[ \t]*\r?\n([\s\S]*?)\r?\n(?:---|\.\.\.)[ \t]*(?:\r?\n|$)/.exec(text);
  if (!m) return { body: text };
  const t = /^title:[ \t]*(.+)$/m.exec(m[1]);
  const title = t ? t[1].trim().replace(/^(['"])(.*)\1$/, '$2') : undefined;
  return { title: title || undefined, body: text.slice(m[0].length) };
}

/** GitHub-style heading slug, used to resolve `#anchor` links. */
export function slugify(text: string): string {
  return text
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s_-]/gu, '')
    .replace(/\s/g, '-');
}

function plainText(token: Token): string {
  if (!token.children) return token.content;
  return token.children
    .map((c) => (c.type === 'text' || c.type === 'code_inline' ? c.content : c.type === 'softbreak' ? ' ' : ''))
    .join('');
}

/** First level-1 heading of a document (its natural page title), if any. */
export function firstHeading(body: string): string | undefined {
  const tokens = new MarkdownIt({ html: false }).parse(body, {});
  for (let i = 0; i < tokens.length; i++) {
    if (tokens[i].type === 'heading_open' && tokens[i].tag === 'h1') {
      return plainText(tokens[i + 1]).trim() || undefined;
    }
  }
  return undefined;
}

/** Give two different assets with the same filename distinct attachment names. */
function attachmentName(path: string, taken: Map<string, string>): string {
  const existing = taken.get(path);
  if (existing) return existing;
  const used = new Set(taken.values());
  const base = basename(path);
  let name = base;
  for (let n = 2; used.has(name); n++) {
    const dot = base.lastIndexOf('.');
    name = dot > 0 ? `${base.slice(0, dot)}-${n}${base.slice(dot)}` : `${base}-${n}`;
  }
  taken.set(path, name);
  return name;
}

function splitHref(href: string): { path: string; anchor: string } {
  const i = href.indexOf('#');
  return i === -1 ? { path: href, anchor: '' } : { path: href.slice(0, i), anchor: href.slice(i + 1) };
}

/** Mark task-list items and GitHub alert blockquotes so the renderer can map them. */
function annotate(tokens: Token[]): void {
  const listStack: Token[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    if (t.type === 'bullet_list_open') {
      // A list is a task list only if every direct item starts with [ ] or [x].
      let depth = 0;
      let items = 0;
      let tasks = 0;
      for (let j = i + 1; j < tokens.length; j++) {
        const u = tokens[j];
        if (u.type === 'bullet_list_open' || u.type === 'ordered_list_open') depth++;
        else if (u.type === 'bullet_list_close' || u.type === 'ordered_list_close') {
          if (depth === 0) break;
          depth--;
        } else if (u.type === 'list_item_open' && depth === 0) {
          items++;
          const inline = tokens[j + 2];
          if (tokens[j + 1]?.type === 'paragraph_open' && inline?.type === 'inline' && /^\[[ xX]\]\s/.test(inline.content)) {
            tasks++;
          }
        }
      }
      t.meta = { taskList: items > 0 && items === tasks };
      listStack.push(t);
    } else if (t.type === 'ordered_list_open') {
      t.meta = { taskList: false };
      listStack.push(t);
    } else if (t.type === 'bullet_list_close' || t.type === 'ordered_list_close') {
      t.meta = { taskList: listStack.pop()?.meta?.taskList ?? false };
    } else if (t.type === 'list_item_open' || t.type === 'list_item_close') {
      const inTaskList = listStack[listStack.length - 1]?.meta?.taskList ?? false;
      t.meta = { task: inTaskList };
      if (inTaskList && t.type === 'list_item_open') {
        const inline = tokens[i + 2];
        const m = /^\[([ xX])\]\s+/.exec(inline.content)!;
        t.meta.done = m[1] !== ' ';
        inline.content = inline.content.slice(m[0].length);
        const first = inline.children?.[0];
        if (first?.type === 'text') first.content = first.content.replace(/^\[[ xX]\]\s+/, '');
      }
    } else if (t.type === 'blockquote_open') {
      const inline = tokens[i + 2];
      const m = tokens[i + 1]?.type === 'paragraph_open' && inline?.type === 'inline'
        ? /^\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\][ \t]*(\r?\n|$)/i.exec(inline.content)
        : null;
      if (m) {
        const macro = ALERTS[m[1].toUpperCase()];
        t.meta = { macro };
        inline.content = inline.content.slice(m[0].length);
        const kids = inline.children ?? [];
        if (kids[0]?.type === 'text') kids.shift(); // the "[!NOTE]" marker
        if (kids[0]?.type === 'softbreak') kids.shift();
        // Tag the matching close token.
        let depth = 0;
        for (let j = i + 1; j < tokens.length; j++) {
          if (tokens[j].type === 'blockquote_open') depth++;
          else if (tokens[j].type === 'blockquote_close') {
            if (depth === 0) {
              tokens[j].meta = { macro };
              break;
            }
            depth--;
          }
        }
      }
    }
  }
}

export interface ConvertOptions {
  /** Drop the first H1 because it is used as the page title. */
  stripFirstHeading?: boolean;
}

export function markdownToStorage(body: string, ctx: ConvertContext, options: ConvertOptions = {}): ConvertResult {
  const attachments = new Map<string, string>();
  const warnings: string[] = [];
  const md = new MarkdownIt({ html: false, xhtmlOut: true, linkify: true });
  const env = {};
  const tokens = md.parse(body, env);

  if (options.stripFirstHeading) {
    const i = tokens.findIndex((t) => t.type === 'heading_open');
    if (i !== -1 && tokens[i].tag === 'h1') tokens.splice(i, 3);
  }
  annotate(tokens);

  // Heading text by slug, so "#some-heading" links can target Confluence anchors.
  const headings = new Map<string, string>();
  tokens.forEach((t, i) => {
    if (t.type === 'heading_open') {
      const text = plainText(tokens[i + 1]).trim();
      if (!headings.has(slugify(text))) headings.set(slugify(text), text);
    }
  });

  const r = md.renderer.rules;

  const codeMacro = (code: string, info: string): string => {
    const raw = info.trim().split(/\s+/)[0].toLowerCase();
    const lang = LANGUAGE_ALIASES[raw] ?? raw;
    const param = lang ? `<ac:parameter ac:name="language">${escapeXml(lang)}</ac:parameter>` : '';
    return `<ac:structured-macro ac:name="code">${param}<ac:plain-text-body>${cdata(code.replace(/\n$/, ''))}</ac:plain-text-body></ac:structured-macro>\n`;
  };
  r.fence = (toks, idx) => codeMacro(toks[idx].content, toks[idx].info);
  r.code_block = (toks, idx) => codeMacro(toks[idx].content, '');

  r.image = (toks, idx) => {
    const token = toks[idx];
    const src = token.attrGet('src') ?? '';
    const alt = plainText(token);
    const altAttr = alt ? ` ac:alt="${escapeXml(alt)}"` : '';
    if (isExternal(src)) {
      return `<ac:image${altAttr}><ri:url ri:value="${escapeXml(src)}" /></ac:image>`;
    }
    const path = resolveFrom(ctx.filePath, splitHref(src).path);
    if (!ctx.hasAsset(path)) {
      warnings.push(`Image not found: ${src}`);
      return escapeXml(alt || src);
    }
    const name = attachmentName(path, attachments);
    return `<ac:image${altAttr}><ri:attachment ri:filename="${escapeXml(name)}" /></ac:image>`;
  };

  // Links: each link_open pushes the closing markup its link_close must emit.
  const closers: string[] = [];
  r.link_open = (toks, idx) => {
    const href = toks[idx].attrGet('href') ?? '';
    const plain = () => {
      closers.push('</a>');
      return `<a href="${escapeXml(href)}">`;
    };
    if (isExternal(href)) return plain();

    const { path: rawPath, anchor } = splitHref(href);
    if (!rawPath) {
      // Same-page anchor.
      let slug = anchor;
      try {
        slug = decodeURIComponent(anchor);
      } catch {
        /* keep as written */
      }
      const heading = headings.get(slug.toLowerCase());
      if (!heading) return plain();
      closers.push('</ac:link-body></ac:link>');
      return `<ac:link ac:anchor="${escapeXml(heading)}"><ac:link-body>`;
    }

    const path = resolveFrom(ctx.filePath, rawPath);
    const title = isMarkdown(path)
      ? ctx.pageTitleFor(path)
      : ctx.pageTitleFor(`${path}/README.md`) ?? ctx.pageTitleFor(path); // link to a folder
    if (title !== undefined) {
      closers.push('</ac:link-body></ac:link>');
      return `<ac:link><ri:page ri:content-title="${escapeXml(title)}" /><ac:link-body>`;
    }
    if (ctx.hasAsset(path)) {
      const name = attachmentName(path, attachments);
      closers.push('</ac:link-body></ac:link>');
      return `<ac:link><ri:attachment ri:filename="${escapeXml(name)}" /><ac:link-body>`;
    }
    warnings.push(`Link target not found: ${href}`);
    closers.push('');
    return '';
  };
  r.link_close = () => closers.pop() ?? '</a>';

  r.bullet_list_open = (toks, idx, opts, _env, self) =>
    toks[idx].meta?.taskList ? '<ac:task-list>\n' : self.renderToken(toks, idx, opts);
  r.bullet_list_close = (toks, idx, opts, _env, self) =>
    toks[idx].meta?.taskList ? '</ac:task-list>\n' : self.renderToken(toks, idx, opts);
  r.list_item_open = (toks, idx, opts, _env, self) =>
    toks[idx].meta?.task
      ? `<ac:task><ac:task-status>${toks[idx].meta.done ? 'complete' : 'incomplete'}</ac:task-status><ac:task-body>`
      : self.renderToken(toks, idx, opts);
  r.list_item_close = (toks, idx, opts, _env, self) =>
    toks[idx].meta?.task ? '</ac:task-body></ac:task>\n' : self.renderToken(toks, idx, opts);

  r.blockquote_open = (toks, idx, opts, _env, self) =>
    toks[idx].meta?.macro
      ? `<ac:structured-macro ac:name="${toks[idx].meta.macro}"><ac:rich-text-body>\n`
      : self.renderToken(toks, idx, opts);
  r.blockquote_close = (toks, idx, opts, _env, self) =>
    toks[idx].meta?.macro ? '</ac:rich-text-body></ac:structured-macro>\n' : self.renderToken(toks, idx, opts);

  const storage = md.renderer.render(tokens, md.options, env).trim();
  return { storage, attachments, warnings };
}
