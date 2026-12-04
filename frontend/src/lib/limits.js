// Character limits for long text fields. All sit inside the API's own limits
// (docs/openapi.json: artist bio and tier description allow up to 4000).
export const LIMITS = {
  userBio: 300, // Settings → About you → Bio
  artistBio: 1000, // "About you and your art"
  tierDescription: 1000, // "What's included"
  orderBrief: 300, // "Tell [artist] about your idea" (API allows 5000)
  revisionNote: 300, // "What would you like changed?" (API allows 5000)
  artistUpdateNote: 300, // "Notes for the commissioner" on sketch / WIP updates (API allows 5000)
};

/**
 * The next value for a limited field. Typing or pasting past `max` is clamped;
 * text saved before a limit existed may be longer, so it can always be
 * shortened but never grow.
 */
export function clampText(prev, next, max) {
  if (next.length <= max || next.length < prev.length) return next;
  return next.slice(0, Math.max(max, prev.length));
}

/** "Shorten … to N characters" when `text` is over `max`, else ''. */
export function overLimitMessage(label, text, max) {
  const n = text.trim().length;
  return n > max ? `${label} is ${n.toLocaleString()} characters. Shorten it to ${max.toLocaleString()} to save.` : '';
}

/** Characters that count toward a "not counting spaces" limit. */
export function countNonSpace(text) {
  return String(text || '').replace(/\s+/g, '').length;
}

/**
 * The next value for a field limited to `max` characters NOT counting spaces,
 * line breaks or tabs. Only the newly typed or pasted part is trimmed (so an
 * insertion in the middle never eats the text after it), and text can always be
 * shortened. Returns `{ value, clamped }`; `clamped` means something was cut.
 */
export function fitNonSpace(prev, next, max) {
  if (countNonSpace(next) <= max || countNonSpace(next) <= countNonSpace(prev)) return { value: next, clamped: false };
  let start = 0;
  while (start < prev.length && start < next.length && prev[start] === next[start]) start += 1;
  let end = 0;
  while (end < prev.length - start && end < next.length - start
    && prev[prev.length - 1 - end] === next[next.length - 1 - end]) end += 1;
  const before = next.slice(0, start);
  const after = next.slice(next.length - end);
  let budget = max - countNonSpace(before) - countNonSpace(after);
  let kept = '';
  for (const ch of next.slice(start, next.length - end)) {
    if (/\s/.test(ch)) kept += ch;
    else if (budget > 0) {
      kept += ch;
      budget -= 1;
    } else break;
  }
  return { value: before + kept + after, clamped: true };
}
