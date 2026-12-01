// Shared Blob helpers. The store is private, so reads go through `get` (which
// authenticates via the deployment's OIDC token) and content is streamed back.
import { get, put } from "@vercel/blob";
import { dangerouslyDeleteByTag } from "@vercel/functions";

export async function readBlobText(pathname: string, useCache = true): Promise<string | null> {
  const r = await get(pathname, { access: "private", useCache });
  if (!r || r.statusCode !== 200) return null;
  return new Response(r.stream as unknown as ReadableStream).text();
}

export async function readBlobJson<T>(pathname: string, useCache = true): Promise<T | null> {
  const t = await readBlobText(pathname, useCache);
  if (t === null) return null;
  try {
    return JSON.parse(t) as T;
  } catch {
    return null;
  }
}

// /api/data lets the CDN hold a public set's files for days, tagged by set, so
// every write under sets/<slug>/ must drop that set's cached copies.
export const setCacheTag = (slug: string) => `set-${slug}`;
const SET_PATH = /^sets\/([a-z0-9-]+)\//;
const INDEX_PATH = "sets/index.json";

export async function purgeSets(slugs: Iterable<string>) {
  const tags = [...new Set(slugs)].map(setCacheTag);
  if (!tags.length) return;
  try { await dangerouslyDeleteByTag(tags); } catch (e) { console.warn(`[cache-purge] ${(e as Error).message}`); }
}

// Sets whose index row changed (visibility, removal, ...) between two indexes.
function changedSlugs(before: { sets?: { slug: string }[] } | null, after: { sets?: { slug: string }[] } | null): string[] {
  const old = new Map((before?.sets || []).map((s) => [s.slug, JSON.stringify(s)]));
  const now = new Map((after?.sets || []).map((s) => [s.slug, JSON.stringify(s)]));
  const out: string[] = [];
  for (const [slug, v] of now) if (old.get(slug) !== v) out.push(slug);
  for (const slug of old.keys()) if (!now.has(slug)) out.push(slug);
  return out;
}

const putRaw = (path: string, obj: unknown) =>
  put(path, JSON.stringify(obj), { access: "private", contentType: "application/json", addRandomSuffix: false, allowOverwrite: true });

// Write a JSON blob and purge whatever cached set data it makes stale.
export async function putJson(path: string, obj: unknown, purge = true) {
  if (path === INDEX_PATH) {
    const before = purge ? await readBlobJson<{ sets: { slug: string }[] }>(INDEX_PATH, false) : null;
    const r = await putRaw(path, obj);
    if (purge) await purgeSets(changedSlugs(before, obj as { sets: { slug: string }[] }));
    return r;
  }
  const r = await putRaw(path, obj);
  const m = SET_PATH.exec(path);
  if (purge && m) await purgeSets([m[1]]);
  return r;
}
