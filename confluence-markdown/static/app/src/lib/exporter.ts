/** Exports a page tree or a whole space to a zip of Markdown files. */
import JSZip from 'jszip';
import type { ConfluenceClient, PageContent } from './confluence';
import { storageToMarkdown } from './storage2md';

export interface ExportProgress {
  done: number;
  total: number;
  current: string;
}

export interface ExportOptions {
  /** Export this page and everything under it; omit to export the whole space. */
  rootPageId?: string;
  spaceId: string;
  includeAttachments: boolean;
  onProgress(p: ExportProgress): void;
  signal?: AbortSignal;
}

export interface ExportResult {
  zip: Blob;
  pageCount: number;
  attachmentCount: number;
  /** Attachments that could not be downloaded. */
  missing: string[];
  /** Macro names that have no Markdown equivalent. */
  unsupported: string[];
  cancelled: boolean;
}

interface Node {
  page: PageContent;
  children: Node[];
  /** Folder that holds this page's file, relative to the zip root. */
  dir: string;
  /** Path of the Markdown file. */
  file: string;
}

/** A filename that is safe on Windows, macOS and Linux. */
export function safeName(title: string): string {
  const name = title
    .replace(/[\\/:*?"<>|\u0000-\u001f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/[. ]+$/, '');
  return (name || 'Untitled').slice(0, 120);
}

function relative(fromDir: string, toPath: string): string {
  const from = fromDir ? fromDir.split('/') : [];
  const to = toPath.split('/');
  let i = 0;
  while (i < from.length && i < to.length - 1 && from[i] === to[i]) i++;
  return [...from.slice(i).map(() => '..'), ...to.slice(i)].join('/') || '.';
}

async function collect(client: ConfluenceClient, opts: ExportOptions): Promise<PageContent[]> {
  if (!opts.rootPageId) return client.listSpacePages(opts.spaceId);
  const out: PageContent[] = [];
  const queue = [opts.rootPageId];
  while (queue.length) {
    if (opts.signal?.aborted) break;
    const id = queue.shift()!;
    const page = await client.getPage(id);
    out.push(page);
    opts.onProgress({ done: 0, total: 0, current: `Finding pages… ${out.length}` });
    for (const c of await client.listChildren(id)) queue.push(c.id);
  }
  // The chosen page is the top of the export regardless of where it sits in the space.
  if (out.length) out[0] = { ...out[0], parentId: undefined };
  return out;
}

/** Lay pages out as files: a page with children becomes a folder with a README.md. */
function layout(pages: PageContent[]): Node[] {
  const byId = new Map(pages.map((p) => [p.id, { page: p, children: [], dir: '', file: '' } as Node]));
  const roots: Node[] = [];
  for (const node of byId.values()) {
    const parent = node.page.parentId ? byId.get(node.page.parentId) : undefined;
    (parent ? parent.children : roots).push(node);
  }
  const place = (nodes: Node[], dir: string) => {
    const used = new Set<string>();
    for (const node of nodes) {
      const base = safeName(node.page.title);
      let name = base;
      for (let n = 2; used.has(name.toLowerCase()); n++) name = `${base} (${n})`;
      used.add(name.toLowerCase());
      if (node.children.length) {
        node.dir = dir ? `${dir}/${name}` : name;
        node.file = `${node.dir}/README.md`;
        place(node.children, node.dir);
      } else {
        node.dir = dir;
        node.file = dir ? `${dir}/${name}.md` : `${name}.md`;
      }
    }
  };
  place(roots, '');
  return [...byId.values()];
}

export async function runExport(client: ConfluenceClient, opts: ExportOptions): Promise<ExportResult> {
  opts.onProgress({ done: 0, total: 0, current: 'Finding pages…' });
  const pages = await collect(client, opts);
  const nodes = layout(pages);
  const fileByTitle = new Map(nodes.map((n) => [n.page.title, n.file]));
  const zip = new JSZip();
  const missing: string[] = [];
  const unsupported = new Set<string>();
  let attachmentCount = 0;
  let cancelled = false;
  // Pages that share a folder share its attachments/ directory; keep same-named files apart.
  const owners = new Map<string, string>();
  const attachmentFile = (node: Node, filename: string): string => {
    const dir = node.dir ? `${node.dir}/attachments` : 'attachments';
    const plain = `${dir}/${filename}`;
    const owner = owners.get(plain.toLowerCase());
    if (owner === undefined || owner === node.page.id) {
      owners.set(plain.toLowerCase(), node.page.id);
      return plain;
    }
    return `${dir}/${safeName(node.page.title)} - ${filename}`;
  };

  for (const [i, node] of nodes.entries()) {
    if (opts.signal?.aborted) {
      cancelled = true;
      break;
    }
    opts.onProgress({ done: i, total: nodes.length, current: node.page.title });
    const converted = storageToMarkdown(node.page.storage, {
      linkToPage: (title) => {
        const target = fileByTitle.get(title);
        return target ? relative(node.dir, target) : undefined;
      },
      attachmentPath: (filename) => relative(node.dir, attachmentFile(node, filename)),
    });
    converted.unsupported.forEach((m) => unsupported.add(m));
    zip.file(node.file, `# ${node.page.title}\n\n${converted.markdown}\n`);

    if (opts.includeAttachments && converted.attachments.length) {
      try {
        const available = new Map((await client.listAttachments(node.page.id)).map((a) => [a.title, a]));
        for (const filename of converted.attachments) {
          const att = available.get(filename);
          if (!att) {
            missing.push(`${node.page.title}: ${filename}`);
            continue;
          }
          try {
            zip.file(attachmentFile(node, filename), await client.downloadAttachment(att));
            attachmentCount++;
          } catch {
            missing.push(`${node.page.title}: ${filename}`);
          }
        }
      } catch {
        converted.attachments.forEach((f) => missing.push(`${node.page.title}: ${f}`));
      }
    }
  }

  opts.onProgress({ done: nodes.length, total: nodes.length, current: 'Packing…' });
  const blob = await zip.generateAsync({ type: 'blob', compression: 'DEFLATE' });
  return { zip: blob, pageCount: nodes.length, attachmentCount, missing, unsupported: [...unsupported], cancelled };
}

export function download(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}
