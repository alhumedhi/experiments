import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { connect, type AppContext, type ConfluenceClient, type PageRef } from './lib/confluence';
import { download, runExport, safeName, type ExportProgress, type ExportResult } from './lib/exporter';
import { fromDrop, fromFileList, fromPastedText } from './lib/files';
import { runImport, undoImport, type ImportProgress, type ImportResult } from './lib/importer';
import { buildPlan, flatten, type ImportPlan, type SourceFile } from './lib/planner';
import { sampleFiles } from './lib/sample';

type OpenLink = (url: string) => void;

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

function Icon({ d, size = 16 }: { d: string; size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d={d} />
    </svg>
  );
}
const ICON = {
  page: 'M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8zM14 3v5h5M9 13h6M9 17h4',
  folder: 'M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z',
  upload: 'M12 16V4M7 9l5-5 5 5M4 20h16',
  check: 'M5 12.5l4.5 4.5L19 7.5',
};

/** Search-as-you-type page chooser. */
function PagePicker(props: {
  client: ConfluenceClient;
  spaceKey: string;
  value?: PageRef;
  onChange(page?: PageRef): void;
  placeholder: string;
  id: string;
}) {
  const { client, spaceKey, value, onChange } = props;
  const [query, setQuery] = useState('');
  const [open, setOpen] = useState(false);
  const [results, setResults] = useState<PageRef[] | null>(null);
  const [active, setActive] = useState(0);

  useEffect(() => {
    if (!open) return;
    let stale = false;
    const timer = setTimeout(async () => {
      try {
        const found = await client.searchPages(spaceKey, query);
        if (!stale) {
          setResults(found);
          setActive(0);
        }
      } catch {
        if (!stale) setResults([]);
      }
    }, 180);
    return () => {
      stale = true;
      clearTimeout(timer);
    };
  }, [client, spaceKey, query, open]);

  const pick = (page: PageRef) => {
    onChange(page);
    setQuery('');
    setOpen(false);
  };

  return (
    <div className="picker">
      <input
        id={props.id}
        role="combobox"
        aria-expanded={open}
        aria-autocomplete="list"
        autoComplete="off"
        placeholder={props.placeholder}
        value={open ? query : value?.title ?? ''}
        onFocus={() => setOpen(true)}
        onBlur={() => setTimeout(() => setOpen(false), 150)}
        onChange={(e) => {
          setQuery(e.target.value);
          setOpen(true);
        }}
        onKeyDown={(e) => {
          if (!results?.length) return;
          if (e.key === 'ArrowDown') setActive((a) => Math.min(a + 1, results.length - 1));
          else if (e.key === 'ArrowUp') setActive((a) => Math.max(a - 1, 0));
          else if (e.key === 'Enter') pick(results[active]);
          else if (e.key === 'Escape') setOpen(false);
          else return;
          e.preventDefault();
        }}
      />
      {open && (
        <div className="menu" role="listbox">
          {results === null && <div className="empty">Searching…</div>}
          {results?.length === 0 && <div className="empty">No pages match “{query}”</div>}
          {results?.map((page, i) => (
            <button key={page.id} role="option" aria-selected={i === active} className={i === active ? 'active' : ''} onMouseDown={(e) => e.preventDefault()} onClick={() => pick(page)}>
              {page.title}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

function Progress({ title, current, done, total, onCancel }: { title: string; current: string; done: number; total: number; onCancel?: () => void }) {
  const pct = total > 0 ? Math.round((done / total) * 100) : 0;
  return (
    <div className="card progress" role="status" aria-live="polite">
      <h2>{title}</h2>
      <div className="now">{current || ' '}</div>
      <div className={`bar${total > 0 ? '' : ' indeterminate'}`}>
        <div style={{ width: `${pct}%` }} />
      </div>
      {total > 0 && <div className="summary">{done} of {total}</div>}
      {onCancel && (
        <div style={{ marginTop: 16 }}>
          <button className="btn" onClick={onCancel}>Stop</button>
        </div>
      )}
    </div>
  );
}

/* ------------------------------------------------------------------ Import */

type ImportStage =
  | { name: 'pick' }
  | { name: 'paste' }
  | { name: 'reading' }
  | { name: 'review'; files: SourceFile[]; plan: ImportPlan; renamed: number }
  | { name: 'running'; progress: ImportProgress }
  | { name: 'done'; result: ImportResult; undone?: number }
  | { name: 'undoing'; result: ImportResult; done: number; total: number };

function ImportView({ client, ctx, openLink }: { client: ConfluenceClient; ctx: AppContext; openLink: OpenLink }) {
  const space = ctx.space!;
  const [stage, setStage] = useState<ImportStage>({ name: 'pick' });
  const [error, setError] = useState('');
  const [over, setOver] = useState(false);
  const [pasted, setPasted] = useState('');
  const [parent, setParent] = useState<PageRef | undefined>();
  const abort = useRef<AbortController | null>(null);
  const folderInput = useRef<HTMLInputElement>(null);
  const fileInput = useRef<HTMLInputElement>(null);

  const review = useCallback(
    async (load: () => Promise<SourceFile[]>) => {
      setError('');
      setStage({ name: 'reading' });
      try {
        const files = await load();
        let plan = buildPlan(files);
        if (plan.pageCount === 0) {
          setStage({ name: 'pick' });
          setError('No Markdown files found. Drop a folder, a .zip or files ending in .md.');
          return;
        }
        // Confluence needs unique titles in a space: rename clashes up front so links stay right.
        const wanted = flatten(plan.roots).map((s) => s.page.title);
        let renamed = 0;
        try {
          const existing = await client.existingTitles(space.id, wanted);
          if (existing.length) {
            plan = buildPlan(files, { existingTitles: existing });
            renamed = existing.length;
          }
        } catch {
          /* If the check fails the import still reports any clash per page. */
        }
        setStage({ name: 'review', files, plan, renamed });
      } catch (e) {
        setStage({ name: 'pick' });
        setError(e instanceof Error ? e.message : 'Could not read those files.');
      }
    },
    [client, space.id],
  );

  const start = async (plan: ImportPlan) => {
    abort.current = new AbortController();
    setStage({ name: 'running', progress: { done: 0, total: plan.pageCount + plan.attachmentCount, current: '' } });
    const result = await runImport(client, plan, {
      spaceId: space.id,
      parentId: parent?.id,
      signal: abort.current.signal,
      onProgress: (progress) => setStage({ name: 'running', progress }),
    });
    setStage({ name: 'done', result });
  };

  const undo = async (result: ImportResult) => {
    setStage({ name: 'undoing', result, done: 0, total: result.created.length });
    const removed = await undoImport(client, result.created, (done, total) => setStage({ name: 'undoing', result, done, total }));
    setStage({ name: 'done', result, undone: removed });
  };

  const reset = () => {
    setStage({ name: 'pick' });
    setError('');
    setPasted('');
  };

  if (stage.name === 'reading') return <Progress title="Reading your files…" current="" done={0} total={0} />;
  if (stage.name === 'running') {
    return <Progress title="Importing into Confluence…" current={stage.progress.current} done={stage.progress.done} total={stage.progress.total} onCancel={() => abort.current?.abort()} />;
  }
  if (stage.name === 'undoing') return <Progress title="Removing imported pages…" current="" done={stage.done} total={stage.total} />;

  if (stage.name === 'done') {
    const { result, undone } = stage;
    if (undone !== undefined) {
      return (
        <div className="card done">
          <h2>Import undone</h2>
          <p>{plural(undone, 'page')} removed. Your space is back to how it was.</p>
          <div className="actions">
            <button className="btn primary" onClick={reset}>Import something else</button>
          </div>
        </div>
      );
    }
    const ok = result.created.length > 0;
    return (
      <div className="card done">
        {ok && <div className="tick"><Icon d={ICON.check} size={28} /></div>}
        <h2>{ok ? `${plural(result.created.length, 'page')} imported` : 'Nothing was imported'}</h2>
        <p>
          {ok && result.attachmentsUploaded > 0 && `${plural(result.attachmentsUploaded, 'image or file', 'images and files')} attached. `}
          {result.cancelled && 'You stopped the import before it finished. '}
          {ok && `The pages are in ${space.name}${parent ? `, under “${parent.title}”` : ''}.`}
        </p>
        <div className="actions">
          {result.roots.slice(0, 3).map((root) => (
            <button key={root.id} className="btn primary" onClick={() => openLink(client.pageUrl(root, ctx))}>
              Open “{root.title}”
            </button>
          ))}
          <button className="btn" onClick={reset}>Import more</button>
          {ok && <button className="btn danger" onClick={() => undo(result)}>Undo import</button>}
        </div>
        {result.failures.length > 0 && (
          <div className="notice error">
            <strong>{plural(result.failures.length, 'item')} could not be imported</strong>
            <ul>
              {result.failures.map((f, i) => (
                <li key={i}>{f.title}: {f.reason}</li>
              ))}
            </ul>
          </div>
        )}
      </div>
    );
  }

  if (stage.name === 'review') {
    const { plan, renamed } = stage;
    const rows = flatten(plan.roots);
    const warnings = rows.flatMap((r) => r.page.warnings.map((w) => `${r.page.title}: ${w}`));
    return (
      <div className="stack">
        <div className="card">
          <header>
            <h2>Ready to import</h2>
            <span className="summary">
              {plural(plan.pageCount, 'page')}
              {plan.attachmentCount > 0 && ` · ${plural(plan.attachmentCount, 'image or file', 'images and files')}`}
            </span>
          </header>
          <ul className="tree" aria-label="Pages that will be created">
            {rows.map(({ page, depth }) => (
              <li key={page.id} style={{ paddingLeft: 16 + depth * 22 }}>
                <span className="ico"><Icon d={page.children.length ? ICON.folder : ICON.page} /></span>
                <span className="title">{page.title}</span>
                <span className="src">{page.sourcePath ?? `${page.folderPath}/`}</span>
                {page.attachments.length > 0 && <span className="badge">{plural(page.attachments.length, 'file')}</span>}
                {page.warnings.length > 0 && <span className="badge warn">{plural(page.warnings.length, 'warning')}</span>}
              </li>
            ))}
          </ul>
        </div>

        {renamed > 0 && (
          <div className="notice info">
            {plural(renamed, 'title')} already existed in {space.name}, so the new {renamed === 1 ? 'page was' : 'pages were'} given a number, like “Setup (2)”. Links between your pages still work.
          </div>
        )}
        {warnings.length > 0 && (
          <details className="notice warn">
            <summary>{plural(warnings.length, 'link or image')} could not be matched to a file. The import will still work.</summary>
            <ul>{warnings.map((w, i) => <li key={i}>{w}</li>)}</ul>
          </details>
        )}
        {plan.ignored.length > 0 && (
          <details className="notice info">
            <summary>{plural(plan.ignored.length, 'file')} will be skipped because no page uses {plan.ignored.length === 1 ? 'it' : 'them'}</summary>
            <ul>{plan.ignored.map((p) => <li key={p}>{p}</li>)}</ul>
          </details>
        )}

        <div className="field">
          <label htmlFor="parent">Put the pages under</label>
          <PagePicker id="parent" client={client} spaceKey={space.key} value={parent} onChange={setParent} placeholder={`Top of ${space.name} (type to choose a page instead)`} />
          {parent && <button className="btn link" onClick={() => setParent(undefined)}>Use the top of the space instead</button>}
        </div>

        <div className="row between">
          <button className="btn" onClick={reset}>Start over</button>
          <button className="btn primary big" onClick={() => start(plan)}>Import {plural(plan.pageCount, 'page')}</button>
        </div>
      </div>
    );
  }

  if (stage.name === 'paste') {
    return (
      <div className="stack paste">
        <label className="label" htmlFor="paste">Paste Markdown to turn it into a page</label>
        <textarea id="paste" autoFocus value={pasted} onChange={(e) => setPasted(e.target.value)} placeholder={'# Page title\n\nPaste your Markdown here…'} />
        <div className="row between">
          <button className="btn" onClick={reset}>Back</button>
          <button className="btn primary" disabled={!pasted.trim()} onClick={() => review(async () => fromPastedText(pasted))}>Continue</button>
        </div>
      </div>
    );
  }

  return (
    <div>
      {error && <div className="notice error" role="alert" style={{ marginBottom: 12 }}>{error}</div>}
      <div
        className={`drop${over ? ' over' : ''}`}
        onDragOver={(e) => {
          e.preventDefault();
          setOver(true);
        }}
        onDragLeave={() => setOver(false)}
        onDrop={(e) => {
          e.preventDefault();
          setOver(false);
          const data = e.dataTransfer;
          review(() => fromDrop(data));
        }}
      >
        <Icon d={ICON.upload} size={36} />
        <h2>Drop a folder of Markdown here</h2>
        <p>Folders become page trees. Images and links between files come along.</p>
        <div className="actions">
          <button className="btn primary" onClick={() => folderInput.current?.click()}>Choose a folder</button>
          <button className="btn" onClick={() => fileInput.current?.click()}>Choose files or a .zip</button>
          <button className="btn" onClick={() => setStage({ name: 'paste' })}>Paste Markdown</button>
        </div>
        <input ref={folderInput} type="file" hidden multiple {...({ webkitdirectory: '' } as object)} onChange={(e) => e.target.files?.length && review(() => fromFileList(e.target.files!))} />
        <input ref={fileInput} type="file" hidden multiple accept=".md,.markdown,.mdown,.mkd,.zip,image/*,.pdf" onChange={(e) => e.target.files?.length && review(() => fromFileList(e.target.files!))} />
      </div>
      <p className="hint">
        Nothing is created until you confirm, and every import can be undone.{' '}
        <button className="btn link" onClick={() => review(async () => sampleFiles())}>Try it with a sample folder</button>
      </p>
    </div>
  );
}

/* ------------------------------------------------------------------ Export */

type ExportStage =
  | { name: 'setup' }
  | { name: 'running'; progress: ExportProgress }
  | { name: 'done'; result: ExportResult; filename: string };

function ExportView({ client, ctx }: { client: ConfluenceClient; ctx: AppContext }) {
  const space = ctx.space!;
  const [scope, setScope] = useState<'space' | 'page'>(ctx.page ? 'page' : 'space');
  const [page, setPage] = useState<PageRef | undefined>(ctx.page);
  const [attachments, setAttachments] = useState(true);
  const [stage, setStage] = useState<ExportStage>({ name: 'setup' });
  const [error, setError] = useState('');
  const abort = useRef<AbortController | null>(null);

  const start = async () => {
    setError('');
    abort.current = new AbortController();
    setStage({ name: 'running', progress: { done: 0, total: 0, current: 'Finding pages…' } });
    try {
      const result = await runExport(client, {
        spaceId: space.id,
        rootPageId: scope === 'page' ? page?.id : undefined,
        includeAttachments: attachments,
        signal: abort.current.signal,
        onProgress: (progress) => setStage({ name: 'running', progress }),
      });
      const filename = `${safeName(scope === 'page' && page ? page.title : space.name)}.zip`;
      if (!result.cancelled) download(result.zip, filename);
      setStage({ name: 'done', result, filename });
    } catch (e) {
      setStage({ name: 'setup' });
      setError(e instanceof Error ? e.message : 'The export failed.');
    }
  };

  if (stage.name === 'running') {
    return <Progress title="Exporting to Markdown…" current={stage.progress.current} done={stage.progress.done} total={stage.progress.total} onCancel={() => abort.current?.abort()} />;
  }

  if (stage.name === 'done') {
    const { result, filename } = stage;
    return (
      <div className="card done">
        {!result.cancelled && <div className="tick"><Icon d={ICON.check} size={28} /></div>}
        <h2>{result.cancelled ? 'Export stopped' : `${plural(result.pageCount, 'page')} exported`}</h2>
        <p>
          {!result.cancelled && `${filename} is in your downloads`}
          {!result.cancelled && result.attachmentCount > 0 && `, with ${plural(result.attachmentCount, 'image or file', 'images and files')}`}
          {!result.cancelled && '.'}
        </p>
        <div className="actions">
          {!result.cancelled && <button className="btn primary" onClick={() => download(result.zip, filename)}>Download again</button>}
          <button className="btn" onClick={() => setStage({ name: 'setup' })}>Export something else</button>
        </div>
        {result.missing.length > 0 && (
          <details className="notice warn">
            <summary>{plural(result.missing.length, 'file')} could not be downloaded</summary>
            <ul>{result.missing.map((m, i) => <li key={i}>{m}</li>)}</ul>
          </details>
        )}
        {result.unsupported.length > 0 && (
          <div className="notice info">
            Some Confluence macros have no Markdown equivalent, so only their text was kept: {result.unsupported.join(', ')}.
          </div>
        )}
      </div>
    );
  }

  return (
    <div className="stack">
      {error && <div className="notice error" role="alert">{error}</div>}
      <div>
        <span className="label">What to export</span>
        <div className="options" role="radiogroup">
          <label className={`option${scope === 'space' ? ' selected' : ''}`}>
            <input type="radio" name="scope" checked={scope === 'space'} onChange={() => setScope('space')} />
            <div>
              <strong>The whole space</strong>
              <span>Every page in {space.name}, in the same tree</span>
            </div>
          </label>
          <label className={`option${scope === 'page' ? ' selected' : ''}`}>
            <input type="radio" name="scope" checked={scope === 'page'} onChange={() => setScope('page')} />
            <div style={{ flex: 1 }}>
              <strong>One page and everything under it</strong>
              <span>Children, grandchildren and deeper are all included</span>
              {scope === 'page' && (
                <div style={{ marginTop: 10 }}>
                  <PagePicker id="export-page" client={client} spaceKey={space.key} value={page} onChange={setPage} placeholder="Type to find a page" />
                </div>
              )}
            </div>
          </label>
        </div>
      </div>
      <label className="check">
        <input type="checkbox" checked={attachments} onChange={(e) => setAttachments(e.target.checked)} />
        Include images and attached files
      </label>
      <div className="row between">
        <span className="summary">You get a .zip of Markdown files, one per page, with folders for the tree.</span>
        <button className="btn primary big" disabled={scope === 'page' && !page} onClick={start}>Export to Markdown</button>
      </div>
    </div>
  );
}

/* --------------------------------------------------------------------- App */

export default function App() {
  const [state, setState] = useState<{ client: ConfluenceClient; ctx: AppContext; openLink: OpenLink } | null>(null);
  const [failed, setFailed] = useState('');
  const [tab, setTab] = useState<'import' | 'export'>('import');

  useEffect(() => {
    (async () => {
      try {
        const { client, bridge } = await connect();
        bridge?.view.theme.enable().catch(() => undefined);
        const ctx = await client.context();
        const openLink: OpenLink = (url) => {
          if (bridge) bridge.router.open(url).catch(() => undefined);
          else window.open(url, '_blank', 'noopener');
        };
        setState({ client, ctx, openLink });
        if (ctx.page) setTab('export');
      } catch (e) {
        setFailed(e instanceof Error ? e.message : 'Could not connect to Confluence.');
      }
    })();
  }, []);

  const where = useMemo(() => (state?.ctx.space ? `${state.ctx.space.name} space` : ''), [state]);

  if (failed) return <div className="app"><div className="notice error" role="alert">{failed}</div></div>;
  if (!state) return <div className="app loading">Loading…</div>;
  if (!state.ctx.space) {
    return <div className="app"><div className="notice info">Open this app from a space’s sidebar to import or export Markdown.</div></div>;
  }

  return (
    <div className="app">
      {state.ctx.demo && <div className="demo-note">Demo mode: this is a preview with a pretend Confluence space. Nothing is saved.</div>}
      <div className="head">
        <div>
          <h1>Markdown import &amp; export</h1>
          <div className="where">{where}</div>
        </div>
        <div className="tabs" role="tablist">
          <button role="tab" aria-selected={tab === 'import'} onClick={() => setTab('import')}>Import</button>
          <button role="tab" aria-selected={tab === 'export'} onClick={() => setTab('export')}>Export</button>
        </div>
      </div>
      <div hidden={tab !== 'import'}><ImportView client={state.client} ctx={state.ctx} openLink={state.openLink} /></div>
      <div hidden={tab !== 'export'}><ExportView client={state.client} ctx={state.ctx} /></div>
    </div>
  );
}
