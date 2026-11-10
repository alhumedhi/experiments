/** Executes an import plan: creates pages parent-first, then attaches their files. */
import type { ConfluenceClient, PageRef } from './confluence';
import { flatten, type ImportPlan } from './planner';

export interface ImportProgress {
  done: number;
  total: number;
  /** What is being worked on right now. */
  current: string;
}

export interface ImportFailure {
  title: string;
  reason: string;
}

export interface ImportResult {
  created: PageRef[];
  /** Top-level pages, for the "open in Confluence" links. */
  roots: PageRef[];
  attachmentsUploaded: number;
  failures: ImportFailure[];
  cancelled: boolean;
}

export interface ImportOptions {
  spaceId: string;
  parentId?: string;
  onProgress(p: ImportProgress): void;
  signal?: AbortSignal;
}

function reason(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

export async function runImport(client: ConfluenceClient, plan: ImportPlan, opts: ImportOptions): Promise<ImportResult> {
  const steps = flatten(plan.roots);
  const total = plan.pageCount + plan.attachmentCount;
  const result: ImportResult = { created: [], roots: [], attachmentsUploaded: 0, failures: [], cancelled: false };
  const ids = new Map<string, string>(); // plan id -> Confluence id
  const skipped = new Set<string>(); // plan ids whose parent failed
  let done = 0;

  for (const { page, parent, depth } of steps) {
    if (opts.signal?.aborted) {
      result.cancelled = true;
      break;
    }
    if (parent && (skipped.has(parent.id) || !ids.has(parent.id))) {
      skipped.add(page.id);
      result.failures.push({ title: page.title, reason: 'Skipped because its parent page could not be created' });
      done += 1 + page.attachments.length;
      continue;
    }
    opts.onProgress({ done, total, current: page.title });
    try {
      const ref = await client.createPage({
        spaceId: opts.spaceId,
        parentId: parent ? ids.get(parent.id) : opts.parentId,
        title: page.title,
        storage: page.storage,
      });
      ids.set(page.id, ref.id);
      result.created.push(ref);
      if (depth === 0) result.roots.push(ref);
    } catch (e) {
      skipped.add(page.id);
      result.failures.push({ title: page.title, reason: reason(e) });
      done += 1 + page.attachments.length;
      continue;
    }
    done++;

    for (const att of page.attachments) {
      if (opts.signal?.aborted) break;
      opts.onProgress({ done, total, current: `${page.title} — ${att.filename}` });
      try {
        await client.uploadAttachment(ids.get(page.id)!, att.filename, att.blob);
        result.attachmentsUploaded++;
      } catch (e) {
        result.failures.push({ title: `${page.title} — ${att.filename}`, reason: reason(e) });
      }
      done++;
    }
  }
  opts.onProgress({ done: total, total, current: '' });
  return result;
}

/** Remove everything an import created, children before parents. */
export async function undoImport(client: ConfluenceClient, created: PageRef[], onProgress?: (done: number, total: number) => void): Promise<number> {
  let removed = 0;
  const list = [...created].reverse();
  for (const [i, page] of list.entries()) {
    try {
      await client.deletePage(page.id);
      removed++;
    } catch {
      /* already gone, or not permitted: leave it */
    }
    onProgress?.(i + 1, list.length);
  }
  return removed;
}
