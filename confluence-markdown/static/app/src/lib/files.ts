/** Reading what the user dropped or picked: folders, zips, loose files, pasted text. */
import JSZip from 'jszip';
import { isMarkdown } from './paths';
import type { SourceFile } from './planner';

const MAX_FILES = 5000;

async function withText(path: string, blob: Blob): Promise<SourceFile> {
  return isMarkdown(path) ? { path, blob, text: await blob.text() } : { path, blob };
}

async function unzip(file: Blob): Promise<SourceFile[]> {
  const zip = await JSZip.loadAsync(file);
  const out: SourceFile[] = [];
  for (const entry of Object.values(zip.files)) {
    if (entry.dir) continue;
    if (out.length >= MAX_FILES) break;
    out.push(await withText(entry.name, await entry.async('blob')));
  }
  return out;
}

async function expand(path: string, file: File): Promise<SourceFile[]> {
  if (/\.zip$/i.test(file.name)) return unzip(file);
  return [await withText(path, file)];
}

/** Files from an <input type="file"> (with or without webkitdirectory). */
export async function fromFileList(list: FileList | File[]): Promise<SourceFile[]> {
  const out: SourceFile[] = [];
  for (const file of Array.from(list)) {
    const path = (file as File & { webkitRelativePath?: string }).webkitRelativePath || file.name;
    out.push(...(await expand(path, file)));
  }
  return out;
}

function readEntries(reader: FileSystemDirectoryReader): Promise<FileSystemEntry[]> {
  return new Promise((resolve, reject) => reader.readEntries(resolve, reject));
}

async function walkEntry(entry: FileSystemEntry, out: SourceFile[]): Promise<void> {
  if (out.length >= MAX_FILES) return;
  const path = entry.fullPath.replace(/^\//, '');
  if (entry.isFile) {
    const file = await new Promise<File>((resolve, reject) => (entry as FileSystemFileEntry).file(resolve, reject));
    out.push(...(await expand(path, file)));
  } else if (entry.isDirectory) {
    if (/^(\.git|node_modules)$/.test(entry.name)) return;
    const reader = (entry as FileSystemDirectoryEntry).createReader();
    // readEntries returns results in batches until it yields an empty array.
    for (let batch = await readEntries(reader); batch.length; batch = await readEntries(reader)) {
      for (const child of batch) await walkEntry(child, out);
    }
  }
}

/** Files from a drag-and-drop, including whole folders. */
export async function fromDrop(data: DataTransfer): Promise<SourceFile[]> {
  const entries = Array.from(data.items)
    .map((item) => (item.kind === 'file' ? item.webkitGetAsEntry?.() : null))
    .filter((e): e is FileSystemEntry => !!e);
  if (entries.length === 0) return fromFileList(data.files);
  const out: SourceFile[] = [];
  for (const entry of entries) await walkEntry(entry, out);
  return out;
}

export function fromPastedText(text: string): SourceFile[] {
  return [{ path: 'Pasted page.md', blob: new Blob([text], { type: 'text/markdown' }), text }];
}
