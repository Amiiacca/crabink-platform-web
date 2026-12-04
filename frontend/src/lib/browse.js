// Sort and filter rules for the Commissions page. Filters live in the URL
// (#/commissions?category=…&sort=…&min=…&max=…&open=1&sensitive=1) so the
// category tiles, the filter panel and the Back button all agree.
import { categoryById, shuffled } from './marketplace';
import { isOpenForCommissions } from './availability';

export const SORTS = [
  { id: 'trending', label: 'Trending' },
  { id: 'random', label: 'Random' },
  { id: 'latest', label: 'Latest' },
];

const MAX_DOLLARS = 1000000; // the API's maximum price is 100,000,000 cents

/**
 * Reads "min"/"max" dollar text. Blank means no limit; a minimum under $1 is the
 * same as no minimum (every price is at least $1). Returns cents or an error.
 */
export function checkPrice(minText, maxText) {
  const read = (text) => {
    const s = String(text ?? '').trim();
    if (!s) return null;
    if (!/^\d+(\.\d{1,2})?$/.test(s)) return Number.NaN;
    return Math.round(Number(s) * 100);
  };
  const min = read(minText);
  const max = read(maxText);
  if (Number.isNaN(min) || Number.isNaN(max)) return { error: 'Use dollars, like 25 or 24.50.' };
  if ((min ?? 0) > MAX_DOLLARS * 100 || (max ?? 0) > MAX_DOLLARS * 100) return { error: 'Prices go up to $1,000,000.' };
  if (max !== null && max < 100) return { error: 'Max price must be at least $1.' };
  if (min !== null && max !== null && min > max) return { error: 'Min price can’t be more than max price.' };
  return { minCents: min !== null && min >= 100 ? min : undefined, maxCents: max ?? undefined };
}

export function parseFilters(params = {}) {
  const category = categoryById(params.category);
  const price = checkPrice(params.min, params.max);
  return {
    q: params.q || '',
    categoryId: category?.id || '',
    category,
    sort: SORTS.some((s) => s.id === params.sort) ? params.sort : 'trending',
    open: params.open === '1',
    sensitive: params.sensitive === '1',
    min: params.min || '',
    max: params.max || '',
    price,
  };
}

/** URL params for a filter state; defaults are left out to keep links short. */
export function toParams(f) {
  return {
    q: f.q || '',
    category: f.categoryId || '',
    sort: f.sort && f.sort !== 'trending' ? f.sort : '',
    min: f.min || '',
    max: f.max || '',
    open: f.open ? '1' : '',
    sensitive: f.sensitive ? '1' : '',
  };
}

/** How many filters are applied (category, price, open now, sensitive content). */
export function activeFilterCount(f) {
  return [f.categoryId, f.min || f.max, f.open, f.sensitive].filter(Boolean).length;
}

/** Small deterministic generator so "Random" stays put until the user reshuffles. */
export function seededRandom(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6D2B79F5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const time = (iso) => (iso ? Date.parse(iso) || 0 : 0);
// Stable sort: ties keep the API's relevance order.
const stable = (list, compare) => list
  .map((item, i) => [item, i])
  .sort(([a, i], [b, j]) => compare(a, b) || i - j)
  .map(([item]) => item);
const momentum = (a, b) => (Number(isOpenForCommissions(b)) - Number(isOpenForCommissions(a)))
  || ((b?.completedOrdersCount || 0) - (a?.completedOrdersCount || 0));

/**
 * trending: open shops first, then most completed commissions.
 * latest: newest join date (from artist details; unknown dates go last).
 * random: seeded shuffle.
 */
export function sortArtists(artists, sort, { details = {}, seed = 1 } = {}) {
  if (sort === 'random') return shuffled(artists, seededRandom(seed));
  if (sort === 'latest') return stable(artists, (a, b) => time(details[b.userId]?.createdAt) - time(details[a.userId]?.createdAt));
  return stable(artists, momentum);
}

/** Tiers follow their artist's momentum for trending, their own creation date for latest. */
export function sortTiers(tiers, sort, { owners = {}, seed = 1 } = {}) {
  if (sort === 'random') return shuffled(tiers, seededRandom(seed + 1));
  if (sort === 'latest') return stable(tiers, (a, b) => time(b.createdAt) - time(a.createdAt));
  return stable(tiers, (a, b) => momentum(owners[a.artistId], owners[b.artistId]));
}
