/**
 * Confluence storage format -> Markdown (GitHub flavoured).
 *
 * Mirrors md2storage so a page survives a round trip: code macros become
 * fenced blocks, panels become alerts, task lists become checkboxes, page
 * links become relative links and attached images point at exported files.
 */
import TurndownService from 'turndown';
import { gfm } from 'turndown-plugin-gfm';

export interface ExportLinkContext {
  /** Relative link to another exported page by its title, if it is in this export. */
  linkToPage(title: string): string | undefined;
  /** Relative path the named attachment of this page will be saved at. */
  attachmentPath(filename: string): string;
}

export interface ExportedPage {
  markdown: string;
  /** Attachment filenames this page references. */
  attachments: string[];
  /** Macros that have no Markdown equivalent and were reduced to their content. */
  unsupported: string[];
}

const PANELS: Record<string, string> = {
  info: 'NOTE',
  tip: 'TIP',
  note: 'IMPORTANT',
  warning: 'WARNING',
  panel: 'NOTE',
};

const DROPPED_MACROS = new Set(['toc', 'children', 'pagetree', 'recently-updated', 'anchor', 'excerpt-include', 'livesearch']);

const VOID = new Set(['area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'source', 'track', 'wbr']);

function escapeHtml(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

/** Make storage XML safe for an HTML parser. */
function prepare(storage: string): string {
  return (
    storage
      // Code bodies go in <pre> so their whitespace survives the HTML parser and Turndown.
      .replace(
        /<ac:plain-text-body>\s*<!\[CDATA\[([\s\S]*?)\]\]>\s*<\/ac:plain-text-body>/g,
        (_m, text: string) => `<ac:plain-text-body><pre>${escapeHtml(text.replace(/\]\]\]\]><!\[CDATA\[>/g, ']]>'))}</pre></ac:plain-text-body>`,
      )
      // CDATA is a comment to an HTML parser; keep its text as escaped content.
      .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, (_m, text: string) => escapeHtml(text))
      // Namespaced elements are not void in HTML, so `<ri:page />` would swallow its siblings.
      .replace(/<([a-zA-Z][\w:-]*)((?:\s+[\w:-]+="[^"]*")*)\s*\/>/g, (m, tag: string, attrs: string) =>
        VOID.has(tag.toLowerCase()) ? m : `<${tag}${attrs}></${tag}>`,
      )
  );
}

function is(node: Node, name: string): node is HTMLElement {
  return node.nodeType === 1 && (node as HTMLElement).nodeName.toLowerCase() === name;
}

function child(el: Element, name: string): HTMLElement | undefined {
  return Array.from(el.children).find((c) => c.nodeName.toLowerCase() === name) as HTMLElement | undefined;
}

function param(macro: Element, name: string): string | undefined {
  const p = Array.from(macro.children).find(
    (c) => c.nodeName.toLowerCase() === 'ac:parameter' && c.getAttribute('ac:name') === name,
  );
  return p?.textContent?.trim() || undefined;
}

function encodePath(path: string): string {
  return path.split('/').map(encodeURIComponent).join('/');
}

export function storageToMarkdown(storage: string, ctx: ExportLinkContext): ExportedPage {
  const attachments = new Set<string>();
  const unsupported = new Set<string>();

  const doc = new DOMParser().parseFromString(`<div id="root">${prepare(storage)}</div>`, 'text/html');
  const root = doc.getElementById('root')!;

  // Confluence tables carry their header as <th> cells in the first body row and wrap
  // cell text in <p>; normalise both so they convert to clean pipe tables.
  for (const table of Array.from(root.querySelectorAll('table'))) {
    for (const cell of Array.from(table.querySelectorAll('td, th'))) {
      const paras = Array.from(cell.children).filter((c) => c.nodeName === 'P');
      paras.forEach((p, i) => {
        while (p.firstChild) cell.insertBefore(p.firstChild, p);
        if (i < paras.length - 1) cell.insertBefore(doc.createElement('br'), p);
        p.remove();
      });
    }
    table.querySelector('colgroup')?.remove();
    const firstRow = table.querySelector('tr');
    if (firstRow && !table.querySelector('thead') && !firstRow.querySelector('th')) {
      for (const td of Array.from(firstRow.children)) {
        const th = doc.createElement('th');
        th.innerHTML = td.innerHTML;
        td.replaceWith(th);
      }
    }
  }

  // Turndown treats unknown (namespaced) elements as inline text. Two fixes keep spacing right:
  // drop the newlines that sit between block-level macros, and give text-less inline elements
  // (images, unlabelled links) a zero-width marker so the spaces around them are not trimmed.
  const blockish = (n: Node | null): boolean =>
    !!n && (is(n, 'ac:task-list') || is(n, 'ac:task') || (is(n, 'ac:structured-macro') && n.getAttribute('ac:name') !== 'status'));
  const walker = doc.createTreeWalker(root, 4 /* NodeFilter.SHOW_TEXT */);
  const stray: Node[] = [];
  for (let n = walker.nextNode(); n; n = walker.nextNode()) {
    if (/^\s*$/.test(n.nodeValue ?? '') && (blockish(n.previousSibling) || blockish(n.nextSibling) || blockish(n.parentNode))) {
      stray.push(n);
    }
  }
  stray.forEach((n) => n.parentNode?.removeChild(n));
  for (const el of Array.from(root.querySelectorAll('*'))) {
    if ((is(el, 'ac:image') || is(el, 'ac:link')) && !el.textContent?.trim()) el.appendChild(doc.createTextNode('\u2060'));
  }

  const td = new TurndownService({
    headingStyle: 'atx',
    codeBlockStyle: 'fenced',
    bulletListMarker: '-',
    emDelimiter: '*',
    hr: '---',
  });
  td.use(gfm);

  const ownFilters = new Set<unknown>();
  const own = (filter: (node: Node) => boolean): TurndownService.FilterFunction => {
    ownFilters.add(filter);
    return filter as TurndownService.FilterFunction;
  };

  // A line break inside a table cell must stay on the row's single line.
  td.addRule('cellBreak', {
    filter: (node) => node.nodeName === 'BR' && !!(node as HTMLElement).closest('td, th'),
    replacement: () => '<br>',
  });

  // Layout wrappers, placeholders and other namespaced containers: keep their content.
  // Registered first because Turndown tries the most recently added rule first.
  td.addRule('confluencePassthrough', {
    filter: (node) => node.nodeType === 1 && /^(ac|ri):/i.test(node.nodeName),
    replacement: (content, node) => (is(node, 'ac:placeholder') || is(node, 'ac:parameter') ? '' : content),
  });

  td.addRule('confluenceMacro', {
    filter: own((node) => is(node, 'ac:structured-macro')),
    replacement: (content, node) => {
      const el = node as HTMLElement;
      const name = el.getAttribute('ac:name') ?? '';
      if (name === 'code' || name === 'noformat') {
        const code = child(el, 'ac:plain-text-body')?.textContent ?? '';
        const lang = param(el, 'language') ?? '';
        const fence = code.includes('```') ? '~~~~' : '```';
        return `\n\n${fence}${lang === 'text' ? '' : lang}\n${code.replace(/\n$/, '')}\n${fence}\n\n`;
      }
      const body = child(el, 'ac:rich-text-body');
      const inner = body ? td.turndown(body.innerHTML).trim() : '';
      if (PANELS[name]) {
        const title = param(el, 'title');
        const lines = [`[!${PANELS[name]}]`, ...(title ? [`**${title}**`, ''] : []), ...inner.split('\n')];
        return `\n\n${lines.map((l) => (l ? `> ${l}` : '>')).join('\n')}\n\n`;
      }
      if (name === 'expand') {
        return `\n\n<details>\n<summary>${escapeHtml(param(el, 'title') ?? 'Details')}</summary>\n\n${inner}\n\n</details>\n\n`;
      }
      if (name === 'status') return `**${param(el, 'title') ?? ''}**`;
      if (DROPPED_MACROS.has(name)) return '';
      unsupported.add(name);
      return inner ? `\n\n${inner}\n\n` : '';
    },
  });

  td.addRule('confluenceImage', {
    filter: own((node) => is(node, 'ac:image')),
    replacement: (_content, node) => {
      const el = node as HTMLElement;
      const alt = el.getAttribute('ac:alt') ?? '';
      const att = child(el, 'ri:attachment')?.getAttribute('ri:filename');
      if (att) {
        attachments.add(att);
        return `![${alt}](${encodePath(ctx.attachmentPath(att))})`;
      }
      const url = child(el, 'ri:url')?.getAttribute('ri:value');
      return url ? `![${alt}](${url})` : '';
    },
  });

  td.addRule('confluenceLink', {
    filter: own((node) => is(node, 'ac:link')),
    replacement: (_content, node) => {
      const el = node as HTMLElement;
      const bodyEl = child(el, 'ac:link-body') ?? child(el, 'ac:plain-text-link-body');
      const body = bodyEl ? td.turndown(bodyEl.innerHTML).replace(/\u2060/g, '').trim() : '';
      const anchor = el.getAttribute('ac:anchor');
      const page = child(el, 'ri:page')?.getAttribute('ri:content-title');
      const att = child(el, 'ri:attachment')?.getAttribute('ri:filename');
      const slug = anchor
        ? `#${anchor.trim().toLowerCase().replace(/[^\p{L}\p{N}\s_-]/gu, '').replace(/\s/g, '-')}`
        : '';
      if (att) {
        attachments.add(att);
        return `[${body || att}](${encodePath(ctx.attachmentPath(att))})`;
      }
      if (page) {
        const target = ctx.linkToPage(page);
        return target ? `[${body || page}](${encodePath(target)}${slug})` : body || page;
      }
      if (slug) return `[${body || anchor}](${slug})`;
      return body;
    },
  });

  td.addRule('confluenceTaskList', {
    filter: (node) => is(node, 'ac:task-list'),
    replacement: (_content, node) => {
      const lines = Array.from((node as HTMLElement).children)
        .filter((c) => c.nodeName.toLowerCase() === 'ac:task')
        .map((task) => {
          const done = child(task, 'ac:task-status')?.textContent?.trim() === 'complete';
          const text = td.turndown(child(task, 'ac:task-body')?.innerHTML ?? '').trim().replace(/\n+/g, ' ');
          return `- [${done ? 'x' : ' '}] ${text}`;
        });
      return `\n\n${lines.join('\n')}\n\n`;
    },
  });

  // Elements with no text (an image, a link without a label) count as blank to Turndown,
  // which would drop them before any rule runs; route those through their rules.
  // (Turndown's typings describe blankRule loosely, hence the cast.)
  const rules = td.rules as unknown as { array: TurndownService.Rule[]; blankRule: { replacement: TurndownService.ReplacementFunction } };
  const ownRules = rules.array.filter((r) => typeof r.filter === 'function' && ownFilters.has(r.filter));
  const blank = rules.blankRule.replacement;
  rules.blankRule.replacement = (content, node, options) => {
    const rule = ownRules.find((r) => (r.filter as TurndownService.FilterFunction)(node as HTMLElement, options));
    return rule?.replacement ? rule.replacement(content, node, options) : blank(content, node, options);
  };

  const markdown = td
    .turndown(root)
    .replace(/\u2060/g, '')
    // Turndown pads list markers with extra spaces; use the conventional single space.
    .replace(/^(\s*(?:\d+\.|-)) {2,}(?=\S)/gm, '$1 ').replace(/\n{3,}/g, '\n\n').trim();
  return { markdown, attachments: [...attachments], unsupported: [...unsupported] };
}
