export type MarkdownLinkPolicy = { kind: 'external'; baseUrl?: string };

export function markdownExternalUrl(value: string, baseUrl?: string): string | undefined {
  if (!value || /[\\\x00-\x1f\x7f]/.test(value)) return;
  try {
    const base = baseUrl ? new URL(baseUrl) : undefined;
    const url = new URL(value, base && /^https?:$/.test(base.protocol) ? base : undefined);
    if (/^https?:$/.test(url.protocol) && !url.username && !url.password) return url.href;
  } catch { /* Invalid links remain text. */ }
}
