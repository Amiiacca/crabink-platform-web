import { fileToAvatarImage } from './images';
import { safeHttpUrl } from './url';

// The API has no avatar field and cannot rename an account, so these preferences
// live in this browser only, per user. The UI says so wherever they are edited.
const keyFor = (userId) => `crabink:profile:${userId}`;
const UPLOAD_PREFIX = /^data:image\/(png|jpeg|webp);base64,/;

export const PRESETS = [
  { id: 'coral', label: 'Coral crab', bg: '#FBD9C4', shell: '#F2622B' },
  { id: 'honey', label: 'Honey crab', bg: '#FDEFB8', shell: '#DE9A12' },
  { id: 'lavender', label: 'Lavender crab', bg: '#E7DDF3', shell: '#7A5BA8' },
  { id: 'rose', label: 'Rose crab', bg: '#FBE1E7', shell: '#D0567A' },
  { id: 'moss', label: 'Moss crab', bg: '#E3F3E1', shell: '#4E8F5B' },
  { id: 'lagoon', label: 'Lagoon crab', bg: '#D9EEF2', shell: '#2F8399' },
  { id: 'cocoa', label: 'Cocoa crab', bg: '#EEDFD3', shell: '#8A5A3B' },
  { id: 'midnight', label: 'Midnight crab', bg: '#D8D0E6', shell: '#3F2A63' },
];

function cleanAvatar(avatar) {
  if (!avatar || typeof avatar.value !== 'string') return null;
  if (avatar.kind === 'preset') return PRESETS.some((p) => p.id === avatar.value) ? avatar : null;
  if (avatar.kind === 'url') return safeHttpUrl(avatar.value) ? avatar : null;
  if (avatar.kind === 'upload') return UPLOAD_PREFIX.test(avatar.value) ? avatar : null;
  return null;
}

export function loadPrefs(userId) {
  try {
    const raw = JSON.parse(window.localStorage.getItem(keyFor(userId)) || '{}') || {};
    return {
      displayName: typeof raw.displayName === 'string' ? raw.displayName.slice(0, 100) : '',
      bio: typeof raw.bio === 'string' ? raw.bio.slice(0, 4000) : '',
      avatar: cleanAvatar(raw.avatar),
    };
  } catch {
    return { displayName: '', bio: '', avatar: null };
  }
}

/** Returns false when the browser refuses to store (private mode, quota). */
export function savePrefs(userId, prefs) {
  try {
    window.localStorage.setItem(keyFor(userId), JSON.stringify(prefs));
    return true;
  } catch {
    return false;
  }
}

/**
 * Center-crops an image file (PNG, JPEG, WebP or GIF, up to 5 MB) to a small square
 * so it fits in browser storage. Throws a friendly error for anything else.
 */
export async function fileToAvatar(file, size = 256) {
  return { kind: 'upload', value: await fileToAvatarImage(file, { size }) };
}

export function roleLabel(user, hasArtistProfile) {
  if (user.role === 'ADMIN') return 'Admin';
  if (hasArtistProfile) return user.role === 'ARTIST' ? 'Artist (seller only)' : 'Artist & commissioner';
  if (user.role === 'ARTIST') return 'Artist (not set up yet)';
  return 'Commissioner';
}

export const canBuy = (user) => user.role === 'CLIENT' || user.role === 'BOTH';
export const canSell = (user) => user.role === 'ARTIST' || user.role === 'BOTH';
