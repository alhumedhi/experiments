/**
 * Turns a set of files (a dropped folder, a zip, loose files) into an import
 * plan: a tree of pages that mirrors the folder structure, with titles decided
 * up front so links between files can be resolved before anything is created.
 */
import { firstHeading, markdownToStorage, splitFrontMatter } from './md2storage';
import { basename, dirname, isMarkdown, naturalCompare, normalize, titleFromFilename } from './paths';

export interface SourceFile {
  /** Path relative to the dropped root, POSIX separators. */
  path: string;
  blob: Blob;
  /** Text content; only read for Markdown files. */
  text?: string;
}

export interface PlannedAttachment {
  /** Tree path of the asset. */
  path: string;
  filename: string;
  blob: Blob;
}

export interface PlannedPage {
  /** Stable id within the plan. */
  id: string;
  title: string;
  /** Tree path of the Markdown source, or undefined for a folder without an index file. */
  sourcePath?: string;
  /** Folder this page represents, if any. */
  folderPath?: string;
  storage: string;
  attachments: PlannedAttachment[];
  warnings: string[];
  children: PlannedPage[];
}

export interface ImportPlan {
  roots: PlannedPage[];
  pageCount: number;
  attachmentCount: number;
  warningCount: number;
  /** Files that are neither Markdown nor referenced by any page. */
  ignored: string[];
}

const INDEX_NAMES = ['readme', 'index', '_index'];
const JUNK = /(^|\/)(\.git|\.github|node_modules|__MACOSX|\.obsidian)(\/|$)|(^|\/)\.DS_Store$|(^|\/)Thumbs\.db$/;

function isIndexFile(path: string): boolean {
  const stem = basename(path).replace(/\.[^.]+$/, '').toLowerCase();
  return isMarkdown(path) && INDEX_NAMES.includes(stem);
}

/** If every file sits under one top folder, return it; it becomes the root page. */
function commonRoot(paths: string[]): string {
  if (paths.length === 0) return '';
  const first = paths[0].split('/')[0];
  return paths.every((p) => p.includes('/') && p.split('/')[0] === first) ? first : '';
}

interface FolderNode {
  path: string;
  index?: SourceFile;
  files: SourceFile[];
  folders: Map<string, FolderNode>;
}

export interface PlanOptions {
  /** Titles that already exist in the destination space (compared case-insensitively). */
  existingTitles?: Iterable<string>;
}

export function buildPlan(input: SourceFile[], options: PlanOptions = {}): ImportPlan {
  const files = input
    .map((f) => ({ ...f, path: normalize(f.path) }))
    .filter((f) => f.path && !JUNK.test(f.path));
  const markdown = files.filter((f) => isMarkdown(f.path));
  const assets = new Map(files.filter((f) => !isMarkdown(f.path)).map((f) => [f.path, f]));

  // Folder tree containing only folders that lead to Markdown.
  const root: FolderNode = { path: '', files: [], folders: new Map() };
  for (const file of markdown) {
    let node = root;
    const parts = dirname(file.path).split('/').filter(Boolean);
    let acc = '';
    for (const part of parts) {
      acc = acc ? `${acc}/${part}` : part;
      let next = node.folders.get(part);
      if (!next) {
        next = { path: acc, files: [], folders: new Map() };
        node.folders.set(part, next);
      }
      node = next;
    }
    if (isIndexFile(file.path) && !node.index) node.index = file;
    else node.files.push(file);
  }

  // Decide every title first, de-duplicated against each other and the space.
  const taken = new Set<string>();
  for (const t of options.existingTitles ?? []) taken.add(t.toLowerCase());
  const titles = new Map<string, string>(); // tree path (file, or folder) -> title
  const unique = (wanted: string): string => {
    const base = wanted.trim().slice(0, 240) || 'Untitled';
    let title = base;
    for (let n = 2; taken.has(title.toLowerCase()); n++) title = `${base} (${n})`;
    taken.add(title.toLowerCase());
    return title;
  };
  const parsed = new Map<string, { body: string; stripHeading: boolean }>();
  const titleForFile = (file: SourceFile, fallback: string): string => {
    const fm = splitFrontMatter(file.text ?? '');
    const h1 = firstHeading(fm.body);
    parsed.set(file.path, { body: fm.body, stripHeading: !fm.title && !!h1 });
    return fm.title ?? h1 ?? fallback;
  };
  const assignTitles = (node: FolderNode): void => {
    if (node.path) {
      const fallback = titleFromFilename(basename(node.path));
      const title = unique(node.index ? titleForFile(node.index, fallback) : fallback);
      titles.set(node.path, title);
      if (node.index) titles.set(node.index.path, title);
    } else if (node.index) {
      // A README at the very top with no enclosing folder is an ordinary page.
      titles.set(node.index.path, unique(titleForFile(node.index, titleFromFilename(basename(node.index.path)))));
    }
    for (const file of [...node.files].sort((a, b) => naturalCompare(a.path, b.path))) {
      titles.set(file.path, unique(titleForFile(file, titleFromFilename(basename(file.path)))));
    }
    for (const key of [...node.folders.keys()].sort(naturalCompare)) assignTitles(node.folders.get(key)!);
  };
  assignTitles(root);

  const referenced = new Set<string>();
  let counter = 0;
  const pageTitleFor = (path: string): string | undefined => {
    if (titles.has(path)) return titles.get(path);
    // Links to a folder's index file under any of its accepted names.
    if (isIndexFile(path)) return titles.get(dirname(path));
    return undefined;
  };

  const pageFromFile = (file: SourceFile, title: string): Omit<PlannedPage, 'children' | 'folderPath'> => {
    const { body, stripHeading } = parsed.get(file.path)!;
    const result = markdownToStorage(
      body,
      { filePath: file.path, pageTitleFor, hasAsset: (p) => assets.has(p) },
      { stripFirstHeading: stripHeading },
    );
    const attachments: PlannedAttachment[] = [];
    for (const [path, filename] of result.attachments) {
      referenced.add(path);
      attachments.push({ path, filename, blob: assets.get(path)!.blob });
    }
    return {
      id: `p${++counter}`,
      title,
      sourcePath: file.path,
      storage: result.storage,
      attachments,
      warnings: result.warnings,
    };
  };

  const CHILDREN_MACRO = '<ac:structured-macro ac:name="children"><ac:parameter ac:name="all">true</ac:parameter></ac:structured-macro>';

  const build = (node: FolderNode): PlannedPage[] => {
    const pages: PlannedPage[] = [];
    if (!node.path && node.index) {
      pages.push({ ...pageFromFile(node.index, titles.get(node.index.path)!), children: [] });
    }
    for (const file of [...node.files].sort((a, b) => naturalCompare(a.path, b.path))) {
      pages.push({ ...pageFromFile(file, titles.get(file.path)!), children: [] });
    }
    for (const key of [...node.folders.keys()].sort(naturalCompare)) {
      const folder = node.folders.get(key)!;
      const title = titles.get(folder.path)!;
      const base = folder.index
        ? pageFromFile(folder.index, title)
        : { id: `p${++counter}`, title, storage: CHILDREN_MACRO, attachments: [], warnings: [] };
      pages.push({ ...base, folderPath: folder.path, children: build(folder) });
    }
    return pages;
  };

  let roots = build(root);
  // A single dropped folder becomes one root page; an empty wrapper around a
  // single child (e.g. a zip's top folder holding one doc) is not worth a page.
  const top = commonRoot(markdown.map((f) => f.path));
  if (top && roots.length === 1 && !roots[0].sourcePath && roots[0].children.length === 1) {
    roots = roots[0].children;
  }

  let pageCount = 0;
  let attachmentCount = 0;
  let warningCount = 0;
  const walk = (pages: PlannedPage[]) => {
    for (const p of pages) {
      pageCount++;
      attachmentCount += p.attachments.length;
      warningCount += p.warnings.length;
      walk(p.children);
    }
  };
  walk(roots);

  const ignored = [...assets.keys()].filter((p) => !referenced.has(p)).sort(naturalCompare);
  return { roots, pageCount, attachmentCount, warningCount, ignored };
}

/** Pages in creation order: parents before children. */
export function flatten(pages: PlannedPage[], parent?: PlannedPage): Array<{ page: PlannedPage; parent?: PlannedPage; depth: number }> {
  const out: Array<{ page: PlannedPage; parent?: PlannedPage; depth: number }> = [];
  const visit = (list: PlannedPage[], par: PlannedPage | undefined, depth: number) => {
    for (const page of list) {
      out.push({ page, parent: par, depth });
      visit(page.children, page, depth + 1);
    }
  };
  visit(pages, parent, 0);
  return out;
}
