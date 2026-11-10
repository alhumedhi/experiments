/** A small sample folder so anyone can see an import work before using their own files. */
import type { SourceFile } from './planner';

// 1x1 transparent PNG.
const PIXEL = Uint8Array.from(atob('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg=='), (c) =>
  c.charCodeAt(0),
);

const DOCS: Record<string, string> = {
  'product-docs/README.md': `# Product docs

Welcome. Start with the [quick start](getting-started/01-quick-start.md), then read the [API guide](api/README.md).

![Architecture](images/architecture.png)

> [!TIP]
> Everything here was imported from a folder of Markdown files.
`,
  'product-docs/getting-started/01-quick-start.md': `# Quick start

1. Install the CLI
2. Sign in
3. Deploy

\`\`\`bash
npm install -g acme
acme login
acme deploy --env production
\`\`\`

- [x] Create an account
- [ ] Invite your team

Next: [configuration](02-configuration.md).
`,
  'product-docs/getting-started/02-configuration.md': `# Configuration

| Setting | Default | Notes |
| --- | --- | --- |
| \`region\` | \`eu-west-1\` | Where your data lives |
| \`retries\` | \`3\` | Per request |

> [!WARNING]
> Changing the region moves your data.

Back to the [overview](../README.md).
`,
  'product-docs/api/README.md': `# API guide

All endpoints are described in [authentication](authentication.md) and [errors](errors.md).
`,
  'product-docs/api/authentication.md': `# Authentication

Send your token in the \`Authorization\` header.

\`\`\`ts
const res = await fetch('/v1/projects', {
  headers: { Authorization: \`Bearer \${token}\` },
});
\`\`\`
`,
  'product-docs/api/errors.md': `# Errors

Errors use standard HTTP status codes. See [authentication](authentication.md) for \`401\`.
`,
};

export function sampleFiles(): SourceFile[] {
  const files: SourceFile[] = Object.entries(DOCS).map(([path, text]) => ({
    path,
    text,
    blob: new Blob([text], { type: 'text/markdown' }),
  }));
  files.push({ path: 'product-docs/images/architecture.png', blob: new Blob([PIXEL], { type: 'image/png' }) });
  return files;
}
