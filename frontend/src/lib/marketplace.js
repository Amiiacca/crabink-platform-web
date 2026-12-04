import { artistsApi, tiersApi } from '../api/client';
import { safeImageSrc } from './url';
import { isOpenForCommissions } from './availability';

// Categories are a browse aid only: each maps to the API's existing `tag` and `q`
// parameters. Terms are single words because multi-word full-text queries require
// every word to match. `tag` is also what the portfolio editor adds for artists.
export const CATEGORIES = [
  { id: 'illustrations', label: 'Illustrations', tag: 'illustration', terms: ['illustration'], from: '#EE9A55', to: '#C9481A', icon: 'brush' },
  { id: '2d-avatars', label: '2D Avatars', tag: '2d-avatar', terms: ['avatar', 'icon'], from: '#E48CA4', to: '#B23E63', icon: 'face' },
  { id: '3d-models', label: '3D Models', tag: '3d-model', terms: ['3d', 'vrchat'], from: '#5FA9B8', to: '#1F6479', icon: 'cube' },
  { id: 'emotes-badges', label: 'Emotes + Badges', tag: 'emotes', terms: ['emote', 'badge'], from: '#D9A21E', to: '#8F5C05', icon: 'smile' },
  { id: 'character-design', label: 'Character Design', tag: 'character-design', terms: ['character'], from: '#A98BD0', to: '#684A96', icon: 'person' },
  { id: 'vtuber-models', label: 'VTuber Models', tag: 'vtuber', terms: ['vtuber', 'live2d'], from: '#8570B8', to: '#3F2A63', icon: 'star' },
  { id: 'reference-sheets', label: 'Reference Sheets', tag: 'reference-sheet', terms: ['reference', 'refsheet'], from: '#B98A67', to: '#6E452B', icon: 'sheet' },
  { id: 'animation', label: 'Animation', tag: 'animation', terms: ['animation'], from: '#DE6A4A', to: '#93300C', icon: 'play' },
  { id: 'pixel-art', label: 'Pixel Art', tag: 'pixel-art', terms: ['pixel'], from: '#6FAF7A', to: '#34693F', icon: 'pixel' },
  { id: 'stickers', label: 'Stickers', tag: 'sticker', terms: ['sticker'], from: '#EE8A6B', to: '#B4446B', icon: 'sticker' },
];

export const categoryById = (id) => CATEGORIES.find((c) => c.id === id) || null;

const PAGE_LIMIT = 48;

function mergeBy(key, pages) {
  const merged = new Map();
  pages.forEach((page) => page.items.forEach((item) => merged.set(item[key], item)));
  return [...merged.values()];
}

const isTruncated = (pages) => pages.some((p) => p.pagination.totalItems > p.items.length);

/**
 * Search artists and tiers. A category combined with `q` keeps only results matching both.
 * Price limits (whole cents, >= 100) use the API's own minPriceCents/maxPriceCents: tiers
 * match on their price, artists when any active tier is in range.
 */
export async function searchMarketplace({ q = '', categoryId = '', openOnly = false, minPriceCents, maxPriceCents } = {}) {
  const text = q.trim().slice(0, 200);
  const category = categoryById(categoryId);
  const price = { minPriceCents, maxPriceCents };
  const base = { limit: PAGE_LIMIT, acceptingCommissions: openOnly ? true : undefined, ...price };

  const artistsFor = (terms, tag) => Promise.all([
    ...(tag ? [artistsApi.list({ ...base, tag })] : []),
    ...terms.map((term) => artistsApi.list({ ...base, q: term })),
  ]);
  const tiersFor = (terms) => Promise.all(
    terms.map((term) => tiersApi.list({ q: term, limit: PAGE_LIMIT, ...price })),
  );

  const jobs = category
    ? [artistsFor(category.terms, category.tag), tiersFor(category.terms)]
    : [artistsFor([text]), tiersFor([text])];
  if (category && text) jobs.push(artistsFor([text]), tiersFor([text]));

  const [artistPages, tierPages, textArtistPages, textTierPages] = await Promise.all(jobs);
  let artists = mergeBy('userId', artistPages);
  let tiers = mergeBy('id', tierPages);
  if (textArtistPages) {
    const artistIds = new Set(mergeBy('userId', textArtistPages).map((a) => a.userId));
    const tierIds = new Set(mergeBy('id', textTierPages).map((t) => t.id));
    artists = artists.filter((a) => artistIds.has(a.userId));
    tiers = tiers.filter((t) => tierIds.has(t.id));
  }
  if (openOnly && tiers.length > 0) {
    // GET /api/tiers has no acceptingCommissions filter, so check each tier's artist.
    const owners = await getArtists(tiers.map((t) => t.artistId), PAGE_LIMIT);
    tiers = tiers.filter((t) => isOpenForCommissions(owners[t.artistId]));
  }
  const pages = [...artistPages, ...tierPages, ...(textArtistPages || []), ...(textTierPages || [])];
  return { artists, tiers, truncated: isTruncated(pages) };
}

// --- Artist detail cache (cover images, previews, names on tier and order cards) ---
// Portfolio images only come from GET /api/artists/{id}, so every card needs one
// detail request. To stay well inside the API rate limit:
//   * each id is fetched at most once per TTL (shared promise, then sessionStorage,
//     so reloading Home within the TTL reuses what this tab already loaded);
//   * at most MAX_CONCURRENT detail requests run at once, app-wide;
//   * after a 429 no new detail requests start for COOLDOWN_MS (cards fall back).
const TTL_MS = 5 * 60 * 1000;
const MAX_CONCURRENT = 4;
const COOLDOWN_MS = 30 * 1000;
const STORE_PREFIX = 'crabink:artist:';
const cache = new Map();
let coolUntil = 0;
let running = 0;
const waiting = [];

function finished() {
  running -= 1;
  pump();
}

function pump() {
  while (running < MAX_CONCURRENT && waiting.length > 0) {
    const job = waiting.shift();
    running += 1;
    job.task().then(job.resolve, job.reject).finally(finished);
  }
}

function schedule(task) {
  return new Promise((resolve, reject) => {
    waiting.push({ task, resolve, reject });
    pump();
  });
}

function readStored(id) {
  try {
    const raw = window.sessionStorage.getItem(STORE_PREFIX + id);
    const hit = raw && JSON.parse(raw);
    return hit && Date.now() - hit.at < TTL_MS && hit.data?.userId === id ? hit : null;
  } catch {
    return null;
  }
}

function writeStored(id, data) {
  try {
    window.sessionStorage.setItem(STORE_PREFIX + id, JSON.stringify({ at: Date.now(), data }));
  } catch {
    // Storage full or blocked: the in-memory cache still works.
  }
}

export function getArtist(id) {
  const hit = cache.get(id);
  if (hit && Date.now() - hit.at < TTL_MS) return hit.promise;
  const stored = readStored(id);
  if (stored) {
    const promise = Promise.resolve(stored.data);
    cache.set(id, { at: stored.at, promise });
    return promise;
  }
  if (Date.now() < coolUntil) return Promise.reject(new Error('Artist details are paused after a rate limit.'));
  const promise = schedule(() => artistsApi.getById(id)).then((data) => {
    writeStored(id, data);
    return data;
  });
  cache.set(id, { at: Date.now(), promise });
  promise.catch((err) => {
    cache.delete(id);
    if (err?.status === 429) coolUntil = Date.now() + COOLDOWN_MS;
  });
  return promise;
}

/** Drop a cached artist, e.g. after the signed-in artist edits their own profile. */
export function forgetArtist(id) {
  cache.delete(id);
  try {
    window.sessionStorage.removeItem(STORE_PREFIX + id);
  } catch {
    // ignore
  }
}

/** Clears the in-memory cache and any rate-limit pause (used between tests). */
export function resetArtistCache() {
  cache.clear();
  coolUntil = 0;
}

/** Details for up to `max` ids; failures are skipped (cards fall back). */
export async function getArtists(ids, max = 16) {
  const unique = [...new Set(ids)].slice(0, max);
  const results = await Promise.allSettled(unique.map((id) => getArtist(id)));
  const found = {};
  results.forEach((r, i) => {
    if (r.status === 'fulfilled') found[unique[i]] = r.value;
  });
  return found;
}

export const MAX_PREVIEW_IMAGES = 6;

/**
 * Up to `max` safe preview images: featured pieces first, mature pieces never,
 * thumbnails preferred (smaller downloads), unsafe or duplicate URLs dropped.
 */
export function previewImages(detail, max = MAX_PREVIEW_IMAGES) {
  const samples = (detail?.showcase?.portfolioSamples || []).filter((s) => !s.isNsfw);
  const ordered = [...samples.filter((s) => s.isFeatured), ...samples.filter((s) => !s.isFeatured)];
  const seen = new Set();
  const out = [];
  for (const s of ordered) {
    const src = safeImageSrc(s.thumbnailUrl || s.imageUrl || '');
    if (src && !seen.has(src)) {
      seen.add(src);
      out.push({ src, title: s.title || '' });
    }
    if (out.length === max) break;
  }
  return out;
}

export function coverOf(detail) {
  return previewImages(detail, 1)[0]?.src || null;
}

/** A shuffled copy (Fisher–Yates). Used for the Home page's random shelves. */
export function shuffled(list, random = Math.random) {
  const out = [...list];
  for (let i = out.length - 1; i > 0; i -= 1) {
    const j = Math.floor(random() * (i + 1));
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}
