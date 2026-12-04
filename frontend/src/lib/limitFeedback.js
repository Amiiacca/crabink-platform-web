import { useEffect, useSyncExternalStore } from 'react';

// "Limit of characters reached" feedback for every <input>/<textarea> with a
// maxLength. One document-level watcher (installed once in App) notices an attempt
// to type or paste past the limit, shakes that field, and records its id; a
// <LimitNote htmlFor="…"> next to the field shows the message until the text drops
// below the limit again.

const reachedIds = new Set();
const listeners = new Set();
const emit = () => listeners.forEach((fn) => fn());

function setReached(id, on) {
  if (!id || reachedIds.has(id) === on) return;
  if (on) reachedIds.add(id);
  else reachedIds.delete(id);
  emit();
}

/** True while the field with this id has hit its limit. */
export function useLimitReached(id) {
  const reached = useSyncExternalStore(
    (fn) => {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    () => reachedIds.has(id),
  );
  // A field that goes away takes its warning with it.
  useEffect(() => () => setReached(id, false), [id]);
  return reached;
}

const TEXT_TYPES = new Set(['', 'text', 'search', 'email', 'url', 'tel', 'password']);
const isLimited = (el) => (el instanceof HTMLTextAreaElement
  || (el instanceof HTMLInputElement && TEXT_TYPES.has(el.type)))
  && el.maxLength > 0 && !el.readOnly && !el.disabled;

function selectionLength(el) {
  try {
    return Math.max(0, (el.selectionEnd ?? 0) - (el.selectionStart ?? 0));
  } catch {
    return 0; // some input types do not expose a selection
  }
}

/** Would inserting `count` characters go past the field's limit? */
export function wouldOverflow(el, count) {
  if (!isLimited(el) || count <= 0) return false;
  return el.value.length - selectionLength(el) + count > el.maxLength;
}

/** Characters a keydown would insert (0 for navigation, editing and shortcut keys). */
export function charsFromKey(e, el) {
  if (e.isComposing || e.ctrlKey || e.metaKey || e.altKey) return 0;
  if (e.key === 'Enter') return el instanceof HTMLTextAreaElement ? 1 : 0;
  return e.key && e.key.length === 1 ? 1 : 0;
}

function shake(el) {
  // Restart the animation even if it is still running (repeated key presses).
  el.removeAttribute('data-limit-shake');
  void el.offsetWidth; // eslint-disable-line no-void
  el.setAttribute('data-limit-shake', '');
  el.addEventListener('animationend', () => el.removeAttribute('data-limit-shake'), { once: true });
}

let lastFlag = { el: null, at: 0 };
function flag(el) {
  setReached(el.id, true); // the message always shows
  const now = Date.now();
  // keydown and beforeinput can both report one key press: shake once for it.
  if (lastFlag.el === el && now - lastFlag.at < 40) return;
  lastFlag = { el, at: now };
  shake(el);
}

/**
 * For limits maxLength can't express (e.g. "not counting spaces"): shake the
 * field and show its LimitNote, or clear the note once it fits again.
 */
export function flagLimit(el) {
  if (el) flag(el);
}
export function clearLimit(id) {
  setReached(id, false);
}

/** Starts watching `doc`; returns a function that stops. */
export function installLimitWatcher(doc = document) {
  const onKeyDown = (e) => {
    const el = e.target;
    if (wouldOverflow(el, charsFromKey(e, el))) flag(el);
  };
  const onPaste = (e) => {
    const el = e.target;
    const text = e.clipboardData?.getData('text') ?? '';
    if (wouldOverflow(el, text.length)) flag(el); // the browser keeps what fits
  };
  // Virtual keyboards often send no useful keydown; beforeinput still says what is coming.
  const onBeforeInput = (e) => {
    const el = e.target;
    if (!e.inputType?.startsWith('insert') || e.inputType === 'insertFromPaste') return;
    if (wouldOverflow(el, Math.max(1, (e.data || '').length))) flag(el);
  };
  const onInput = (e) => {
    const el = e.target;
    if (isLimited(el) && el.value.length < el.maxLength) setReached(el.id, false);
  };
  doc.addEventListener('keydown', onKeyDown, true);
  doc.addEventListener('paste', onPaste, true);
  doc.addEventListener('beforeinput', onBeforeInput, true);
  doc.addEventListener('input', onInput, true);
  return () => {
    doc.removeEventListener('keydown', onKeyDown, true);
    doc.removeEventListener('paste', onPaste, true);
    doc.removeEventListener('beforeinput', onBeforeInput, true);
    doc.removeEventListener('input', onInput, true);
  };
}
