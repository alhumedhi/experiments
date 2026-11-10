/**
 * Confluence access. In Confluence this talks to the REST API through the
 * Forge bridge as the current user; outside it (local dev, the demo) an
 * in-memory mock stands in so the whole UI can be exercised without a site.
 */

export interface SpaceInfo {
  id: string;
  key: string;
  name: string;
}

export interface PageRef {
  id: string;
  title: string;
  parentId?: string;
}

export interface PageContent extends PageRef {
  storage: string;
}

export interface AttachmentRef {
  id: string;
  title: string;
  /** Site-relative download path. */
  downloadPath: string;
}

export interface AppContext {
  space?: SpaceInfo;
  /** Page the app was opened from (content action), if any. */
  page?: PageRef;
  siteUrl: string;
  demo: boolean;
}

export interface ConfluenceClient {
  context(): Promise<AppContext>;
  searchPages(spaceKey: string, query: string): Promise<PageRef[]>;
  /** Which of these titles already exist in the space. */
  existingTitles(spaceId: string, titles: string[]): Promise<string[]>;
  createPage(input: { spaceId: string; parentId?: string; title: string; storage: string }): Promise<PageRef>;
  uploadAttachment(pageId: string, filename: string, blob: Blob): Promise<void>;
  deletePage(pageId: string): Promise<void>;
  getPage(pageId: string): Promise<PageContent>;
  listChildren(pageId: string): Promise<PageRef[]>;
  listSpacePages(spaceId: string): Promise<PageContent[]>;
  listAttachments(pageId: string): Promise<AttachmentRef[]>;
  downloadAttachment(att: AttachmentRef): Promise<Blob>;
  pageUrl(page: PageRef, ctx: AppContext): string;
}

export class ApiError extends Error {
  constructor(message: string, readonly status: number) {
    super(message);
  }
}

type Bridge = typeof import('@forge/bridge');

async function parseError(res: Response): Promise<ApiError> {
  let detail = '';
  try {
    const body = await res.json();
    detail = body?.errors?.[0]?.title ?? body?.message ?? '';
  } catch {
    /* no JSON body */
  }
  return new ApiError(detail || `Confluence returned ${res.status}`, res.status);
}

function forgeClient(bridge: Bridge): ConfluenceClient {
  const call = async (path: string, init?: RequestInit): Promise<Response> => {
    // Confluence rate-limits bursts; back off and retry rather than failing an import.
    for (let attempt = 0; ; attempt++) {
      const res = await bridge.requestConfluence(path, init);
      if (res.status !== 429 || attempt >= 4) {
        if (!res.ok) throw await parseError(res);
        return res;
      }
      const wait = Number(res.headers.get('Retry-After')) || 2 ** attempt;
      await new Promise((r) => setTimeout(r, wait * 1000));
    }
  };
  const json = { Accept: 'application/json', 'Content-Type': 'application/json' };

  /** Follow v2 cursor pagination. */
  const all = async <T>(path: string): Promise<T[]> => {
    const out: T[] = [];
    let next: string | undefined = path;
    while (next) {
      const body: { results: T[]; _links?: { next?: string } } = await (await call(next, { headers: json })).json();
      out.push(...body.results);
      next = body._links?.next;
    }
    return out;
  };

  return {
    async context() {
      const ctx = (await bridge.view.getContext()) as {
        siteUrl?: string;
        extension?: { space?: { id: string; key: string }; content?: { id: string } };
      };
      const ext = ctx.extension ?? {};
      let space: SpaceInfo | undefined;
      if (ext.space?.id) {
        const s = await (await call(`/wiki/api/v2/spaces/${ext.space.id}`, { headers: json })).json();
        space = { id: String(s.id), key: s.key, name: s.name };
      }
      let page: PageRef | undefined;
      if (ext.content?.id) {
        const p = await (await call(`/wiki/api/v2/pages/${ext.content.id}`, { headers: json })).json();
        page = { id: String(p.id), title: p.title, parentId: p.parentId ? String(p.parentId) : undefined };
      }
      return { space, page, siteUrl: ctx.siteUrl ?? '', demo: false };
    },

    async searchPages(spaceKey, query) {
      const q = query.replace(/["\\]/g, ' ').trim();
      const cql = `space = "${spaceKey}" AND type = page${q ? ` AND title ~ "${q}*"` : ''} ORDER BY lastmodified DESC`;
      const res = await call(`/wiki/rest/api/content/search?limit=12&cql=${encodeURIComponent(cql)}`, { headers: json });
      const body = await res.json();
      return (body.results ?? []).map((r: { id: string; title: string }) => ({ id: String(r.id), title: r.title }));
    },

    async existingTitles(spaceId, titles) {
      const found: string[] = [];
      const queue = [...titles];
      const worker = async () => {
        for (let t = queue.shift(); t !== undefined; t = queue.shift()) {
          const res = await call(`/wiki/api/v2/spaces/${spaceId}/pages?limit=1&title=${encodeURIComponent(t)}`, { headers: json });
          if ((await res.json()).results?.length) found.push(t);
        }
      };
      await Promise.all(Array.from({ length: Math.min(6, queue.length) }, worker));
      return found;
    },

    async createPage({ spaceId, parentId, title, storage }) {
      const res = await call('/wiki/api/v2/pages', {
        method: 'POST',
        headers: json,
        body: JSON.stringify({
          spaceId,
          status: 'current',
          title,
          ...(parentId ? { parentId } : {}),
          body: { representation: 'storage', value: storage },
        }),
      });
      const p = await res.json();
      return { id: String(p.id), title: p.title, parentId };
    },

    async uploadAttachment(pageId, filename, blob) {
      const form = new FormData();
      form.append('file', blob, filename);
      form.append('minorEdit', 'true');
      await call(`/wiki/rest/api/content/${pageId}/child/attachment`, {
        method: 'POST',
        headers: { 'X-Atlassian-Token': 'nocheck', Accept: 'application/json' },
        body: form,
      });
    },

    async deletePage(pageId) {
      await call(`/wiki/api/v2/pages/${pageId}`, { method: 'DELETE' });
    },

    async getPage(pageId) {
      const p = await (await call(`/wiki/api/v2/pages/${pageId}?body-format=storage`, { headers: json })).json();
      return {
        id: String(p.id),
        title: p.title,
        parentId: p.parentId ? String(p.parentId) : undefined,
        storage: p.body?.storage?.value ?? '',
      };
    },

    async listChildren(pageId) {
      const rows = await all<{ id: string; title: string }>(`/wiki/api/v2/pages/${pageId}/children?limit=250`);
      return rows.map((r) => ({ id: String(r.id), title: r.title, parentId: pageId }));
    },

    async listSpacePages(spaceId) {
      type Row = { id: string; title: string; parentId?: string; body?: { storage?: { value?: string } } };
      const rows = await all<Row>(`/wiki/api/v2/spaces/${spaceId}/pages?limit=100&status=current&body-format=storage`);
      return rows.map((r) => ({
        id: String(r.id),
        title: r.title,
        parentId: r.parentId ? String(r.parentId) : undefined,
        storage: r.body?.storage?.value ?? '',
      }));
    },

    async listAttachments(pageId) {
      type Row = { id: string; title: string; downloadLink?: string; _links?: { download?: string } };
      const rows = await all<Row>(`/wiki/api/v2/pages/${pageId}/attachments?limit=250`);
      return rows
        .map((r) => ({ id: String(r.id), title: r.title, downloadPath: r.downloadLink ?? r._links?.download ?? '' }))
        .filter((a) => a.downloadPath);
    },

    async downloadAttachment(att) {
      const path = att.downloadPath.startsWith('/wiki') ? att.downloadPath : `/wiki${att.downloadPath}`;
      return (await call(path)).blob();
    },

    pageUrl(page, ctx) {
      return `${ctx.siteUrl}/wiki/pages/viewpage.action?pageId=${page.id}`;
    },
  };
}

/** In-memory stand-in used for local development and the public demo. */
export function mockClient(): ConfluenceClient {
  const space: SpaceInfo = { id: '1001', key: 'ENG', name: 'Engineering' };
  const pages = new Map<string, PageContent>();
  const attachments = new Map<string, Array<AttachmentRef & { blob: Blob }>>();
  let seq = 5000;
  const add = (title: string, storage: string, parentId?: string): string => {
    const id = String(++seq);
    pages.set(id, { id, title, parentId, storage });
    return id;
  };
  const home = add('Engineering home', '<p>Welcome to the <strong>Engineering</strong> space.</p>');
  const handbook = add(
    'Team handbook',
    '<h2>How we work</h2><p>Start with the <ac:link><ri:page ri:content-title="On-call guide" /><ac:link-body>on-call guide</ac:link-body></ac:link>.</p>' +
      '<ac:structured-macro ac:name="info"><ac:rich-text-body><p>Reviewed every quarter.</p></ac:rich-text-body></ac:structured-macro>' +
      '<table><tbody><tr><th>Ritual</th><th>When</th></tr><tr><td>Planning</td><td>Monday</td></tr><tr><td>Demo</td><td>Friday</td></tr></tbody></table>',
    home,
  );
  add(
    'On-call guide',
    '<p>When paged:</p><ac:task-list><ac:task><ac:task-status>complete</ac:task-status><ac:task-body>Acknowledge the alert</ac:task-body></ac:task>' +
      '<ac:task><ac:task-status>incomplete</ac:task-status><ac:task-body>Post in the incident channel</ac:task-body></ac:task></ac:task-list>' +
      '<ac:structured-macro ac:name="code"><ac:parameter ac:name="language">bash</ac:parameter><ac:plain-text-body><![CDATA[kubectl get pods -n prod]]></ac:plain-text-body></ac:structured-macro>',
    handbook,
  );
  add('Release checklist', '<ol><li>Tag the release</li><li>Watch the dashboards</li></ol>', handbook);
  add('Architecture notes', '<p>Services, queues and storage.</p>', home);

  const delay = (ms: number) => new Promise((r) => setTimeout(r, ms));

  return {
    async context() {
      return { space, siteUrl: 'https://example.atlassian.net', demo: true };
    },
    async searchPages(_key, query) {
      await delay(120);
      const q = query.trim().toLowerCase();
      return [...pages.values()].filter((p) => p.title.toLowerCase().includes(q)).slice(0, 12);
    },
    async existingTitles(_spaceId, titles) {
      await delay(150);
      const have = new Set([...pages.values()].map((p) => p.title.toLowerCase()));
      return titles.filter((t) => have.has(t.toLowerCase()));
    },
    async createPage({ parentId, title, storage }) {
      await delay(140);
      if ([...pages.values()].some((p) => p.title.toLowerCase() === title.toLowerCase())) {
        throw new ApiError('A page with this title already exists in the space', 400);
      }
      const id = add(title, storage, parentId ?? home);
      return { id, title, parentId };
    },
    async uploadAttachment(pageId, filename, blob) {
      await delay(90);
      const list = attachments.get(pageId) ?? [];
      list.push({ id: String(++seq), title: filename, downloadPath: `/download/${pageId}/${filename}`, blob });
      attachments.set(pageId, list);
    },
    async deletePage(pageId) {
      await delay(60);
      pages.delete(pageId);
      attachments.delete(pageId);
    },
    async getPage(pageId) {
      await delay(60);
      const p = pages.get(pageId);
      if (!p) throw new ApiError('Page not found', 404);
      return p;
    },
    async listChildren(pageId) {
      await delay(40);
      return [...pages.values()].filter((p) => p.parentId === pageId);
    },
    async listSpacePages() {
      await delay(200);
      return [...pages.values()];
    },
    async listAttachments(pageId) {
      return attachments.get(pageId) ?? [];
    },
    async downloadAttachment(att) {
      for (const list of attachments.values()) {
        const hit = list.find((a) => a.id === att.id);
        if (hit) return hit.blob;
      }
      throw new ApiError('Attachment not found', 404);
    },
    pageUrl(page, ctx) {
      return `${ctx.siteUrl}/wiki/pages/viewpage.action?pageId=${page.id}`;
    },
  };
}

/** The real client inside Confluence, the mock everywhere else. */
export async function connect(): Promise<{ client: ConfluenceClient; bridge?: Bridge }> {
  const embedded = window.self !== window.top && !new URLSearchParams(location.search).has('demo');
  if (!embedded) return { client: mockClient() };
  const bridge = await import('@forge/bridge');
  return { client: forgeClient(bridge), bridge };
}
