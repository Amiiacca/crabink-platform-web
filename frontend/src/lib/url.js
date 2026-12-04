// Uploaded portfolio images: raster data URLs only (never SVG), capped like the API.
export const MAX_IMAGE_SRC_LENGTH = 300000;
const DATA_IMAGE = /^data:image\/(png|jpeg|webp|gif);base64,[A-Za-z0-9+/]+={0,2}$/;

/**
 * A blob: URL this page created itself (URL.createObjectURL), such as a final
 * file downloaded through the API. Blob URLs from other origins are refused.
 */
function isOwnBlobUrl(value) {
  if (typeof window === 'undefined' || !window.location?.origin || window.location.origin === 'null') return false;
  return value.startsWith(`blob:${window.location.origin}/`);
}

/** An http(s) URL, a bounded PNG/JPEG/WebP/GIF data URL, or this page's own blob: URL; anything else becomes null. */
export function safeImageSrc(value) {
  if (typeof value !== 'string') return null;
  const v = value.trim();
  if (v.startsWith('data:')) return v.length <= MAX_IMAGE_SRC_LENGTH && DATA_IMAGE.test(v) ? v : null;
  if (v.startsWith('blob:')) return isOwnBlobUrl(v) ? v : null;
  return safeHttpUrl(v);
}

/** Returns the URL only when it is plain http(s); anything else becomes null. */
export function safeHttpUrl(value) {
  try {
    const url = new URL(String(value).trim());
    return url.protocol === 'https:' || url.protocol === 'http:' ? url.href : null;
  } catch {
    return null;
  }
}
