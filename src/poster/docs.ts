/** Live access to the official Poster API reference (docsify markdown on dev.joinposter.com). */

const BASE = 'https://dev.joinposter.com/en/docs/v3';
const TTL = 6 * 60 * 60 * 1000;
const cache = new Map<string, { at: number; text: string }>();

async function fetchText(url: string): Promise<string> {
  const hit = cache.get(url);
  if (hit && Date.now() - hit.at < TTL) return hit.text;
  const res = await fetch(url, { headers: { 'User-Agent': 'poster-mcp' }, signal: AbortSignal.timeout(20_000) });
  const text = await res.text();
  if (!res.ok || /^\s*<!doctype html|^\s*<html/i.test(text)) throw new Error(`Documentation page not found: ${url}`);
  cache.set(url, { at: Date.now(), text });
  return text;
}

export function docUrl(method: string): string {
  const [section, name] = method.split('.');
  return `${BASE}/web/${section}/${name}`;
}

/** Markdown reference of one method (the PHP request sample shows the exact body structure). */
export async function methodDoc(method: string): Promise<string> {
  if (!/^[A-Za-z]+\.[A-Za-z0-9]+$/.test(method)) throw new Error('Method must look like "section.methodName"');
  const md = await fetchText(`${docUrl(method)}.md`);
  return md.replace(/\n{3,}/g, '\n\n').trim();
}

/** All Web API methods listed in the documentation sidebar, grouped by section. */
export async function listMethods(): Promise<Record<string, Array<{ method: string; title: string }>>> {
  const md = await fetchText(`${BASE}/_sidebar.md`);
  const out: Record<string, Array<{ method: string; title: string }>> = {};
  for (const m of md.matchAll(/\[([^\]]+)\]\(\/?(?:en\/)?docs\/v3\/web\/([A-Za-z]+)\/([A-Za-z0-9]+)\)/g)) {
    const [, title, section, name] = m;
    if (name === 'index') continue;
    (out[section] ??= []).push({ method: `${section}.${name}`, title: title.trim() });
  }
  return out;
}
