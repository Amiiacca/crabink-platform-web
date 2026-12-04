// Local image files: checked, decoded, resized and re-encoded in the browser.
// Re-encoding through a canvas also drops metadata (such as photo location) and
// turns anything that is not a real raster image into an error. SVG is never
// accepted. GIFs become a still of their first frame.
//
// Avatars and unpublished portfolio pieces stay in this browser. Order pictures
// (revision-note references and the watermarked initial sketch) are sent to the
// API as data URLs within its per-picture cap.

export const IMAGE_TYPES = ['image/png', 'image/jpeg', 'image/webp', 'image/gif'];
export const IMAGE_ACCEPT = IMAGE_TYPES.join(',');
const DATA_IMAGE = /^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/]+=*$/;

export const isDataImage = (value) => typeof value === 'string' && DATA_IMAGE.test(value);

/** The API's cap on one portfolio image (docs/openapi.json PortfolioSample.imageUrl). */
export const MAX_PORTFOLIO_IMAGE_CHARS = 300000;
/** The API's request limit for signed-in artist profile writes. */
export const MAX_ARTIST_BODY_BYTES = 4 * 1024 * 1024;

const mb = (bytes) => `${Math.round((bytes / (1024 * 1024)) * 10) / 10} MB`;

/** Throws a friendly error unless `file` is an allowed image type under `maxBytes`. */
export function checkImageFile(file, maxBytes) {
  if (!file) throw new Error('No file was chosen.');
  if (!IMAGE_TYPES.includes(file.type)) throw new Error('Please choose a PNG, JPEG, WebP or GIF image.');
  if (file.size > maxBytes) throw new Error(`That image is ${mb(file.size)}. Please choose one under ${mb(maxBytes)}.`);
}

function decode(file) {
  const objectUrl = URL.createObjectURL(file);
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve({ img, objectUrl });
    img.onerror = () => {
      URL.revokeObjectURL(objectUrl);
      reject(new Error('That file could not be read as an image.'));
    };
    img.src = objectUrl;
  });
}

function draw(img, width, height, crop) {
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#FFF6E9'; // transparent areas would otherwise turn black in JPEG
  ctx.fillRect(0, 0, width, height);
  if (crop) ctx.drawImage(img, crop.x, crop.y, crop.size, crop.size, 0, 0, width, height);
  else ctx.drawImage(img, 0, 0, width, height);
  return canvas;
}

/** Square, center-cropped avatar (default 256px), as a JPEG data URL. */
export async function fileToAvatarImage(file, { size = 256, maxBytes = 5 * 1024 * 1024 } = {}) {
  checkImageFile(file, maxBytes);
  const { img, objectUrl } = await decode(file);
  try {
    const side = Math.min(img.naturalWidth, img.naturalHeight);
    const crop = { x: (img.naturalWidth - side) / 2, y: (img.naturalHeight - side) / 2, size: side };
    return draw(img, size, size, crop).toDataURL('image/jpeg', 0.86);
  } finally {
    URL.revokeObjectURL(objectUrl);
  }
}

/**
 * Portfolio image scaled to fit `maxSide` (default 1200px), as a JPEG data URL that
 * fits the API's per-image cap. Steps down in size and quality until it fits.
 */
export async function fileToPortfolioImage(file, { maxSide = 1200, maxBytes = 10 * 1024 * 1024, maxChars = MAX_PORTFOLIO_IMAGE_CHARS } = {}) {
  checkImageFile(file, maxBytes);
  const { img, objectUrl } = await decode(file);
  try {
    const attempts = [[maxSide, 0.82], [maxSide, 0.7], [1000, 0.7], [900, 0.65], [800, 0.6], [640, 0.55]];
    for (const [side, quality] of attempts) {
      const scale = Math.min(1, side / Math.max(img.naturalWidth, img.naturalHeight));
      const w = Math.max(1, Math.round(img.naturalWidth * scale));
      const h = Math.max(1, Math.round(img.naturalHeight * scale));
      const out = draw(img, w, h).toDataURL('image/jpeg', quality);
      if (out.length <= maxChars) return out;
    }
    throw new Error('That image is too detailed to store even after shrinking it. Try a simpler image, or use a web address instead.');
  } finally {
    URL.revokeObjectURL(objectUrl);
  }
}

// --- Order pictures (docs/openapi.json createOrderUpdate) ---------------------
/** A revision note carries at most this many reference pictures. */
export const MAX_REFERENCE_IMAGES = 5;
/** The API's cap on one order picture (ReferenceImageSrc / previewAssetUrl). */
export const MAX_ORDER_IMAGE_CHARS = 300000;
/** Uploaded sketches are reduced-resolution previews: longest side in pixels (API cap 1024). */
export const SKETCH_PREVIEW_SIDE = 960;

/** A reference picture from this device, shrunk to fit the API's per-picture cap. */
export function fileToReferenceImage(file) {
  return fileToPortfolioImage(file, { maxSide: 1200, maxChars: MAX_ORDER_IMAGE_CHARS });
}

/** Repeats a faint diagonal "CrabInk preview" mark across the whole picture. */
function stampWatermark(canvas, text) {
  const ctx = canvas.getContext('2d');
  const { width, height } = canvas;
  const size = Math.max(14, Math.round(Math.max(width, height) / 18));
  ctx.save();
  ctx.translate(width / 2, height / 2);
  ctx.rotate(-Math.PI / 6);
  ctx.font = `700 ${size}px sans-serif`;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.lineWidth = Math.max(1, size / 12);
  ctx.strokeStyle = 'rgba(0, 0, 0, 0.28)';
  ctx.fillStyle = 'rgba(255, 255, 255, 0.5)';
  const stepX = size * text.length * 0.75;
  const stepY = size * 3;
  const reach = Math.hypot(width, height);
  for (let y = -reach; y <= reach; y += stepY) {
    const offset = (Math.round(y / stepY) % 2) * (stepX / 2);
    for (let x = -reach; x <= reach; x += stepX) {
      ctx.strokeText(text, x + offset, y);
      ctx.fillText(text, x + offset, y);
    }
  }
  ctx.restore();
}

/**
 * The initial sketch the commissioner sees before paying: scaled down to at most
 * SKETCH_PREVIEW_SIDE pixels and covered with a visible watermark, as a JPEG data
 * URL within the API's per-picture cap. The full-resolution file never leaves
 * the artist's device.
 */
export async function fileToSketchPreview(file, { maxBytes = 10 * 1024 * 1024, mark = 'CrabInk preview' } = {}) {
  checkImageFile(file, maxBytes);
  const { img, objectUrl } = await decode(file);
  try {
    const attempts = [[SKETCH_PREVIEW_SIDE, 0.72], [SKETCH_PREVIEW_SIDE, 0.6], [800, 0.6], [640, 0.55], [512, 0.5]];
    for (const [side, quality] of attempts) {
      const scale = Math.min(1, side / Math.max(img.naturalWidth, img.naturalHeight));
      const w = Math.max(1, Math.round(img.naturalWidth * scale));
      const h = Math.max(1, Math.round(img.naturalHeight * scale));
      const canvas = draw(img, w, h);
      stampWatermark(canvas, mark);
      const out = canvas.toDataURL('image/jpeg', quality);
      if (out.length <= MAX_ORDER_IMAGE_CHARS) return out;
    }
    throw new Error('That sketch is too detailed to upload even after shrinking it. Try a simpler export.');
  } finally {
    URL.revokeObjectURL(objectUrl);
  }
}

// --- Final piece (docs/openapi.json CreateDeliverableRequest) -----------------
/** The API stores final files up to 8 MiB (finalImage, decoded). */
export const MAX_FINAL_IMAGE_BYTES = 8 * 1024 * 1024;
const FINAL_DATA_URL = /^data:image\/(png|jpeg|webp|gif);base64,/;

function readAsDataUrl(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || ''));
    reader.onerror = () => reject(new Error('That file could not be read.'));
    reader.readAsDataURL(file);
  });
}

/**
 * The final artwork, ready to submit: the original bytes untouched (as a data
 * URL, stored privately by the API, which computes the checksum) plus the
 * watermarked, reduced-resolution preview the commissioner sees before paying,
 * made with the same watermark as sketches.
 */
export async function fileToFinalPiece(file) {
  checkImageFile(file, MAX_FINAL_IMAGE_BYTES);
  const [original, preview] = await Promise.all([
    readAsDataUrl(file),
    fileToSketchPreview(file, { maxBytes: MAX_FINAL_IMAGE_BYTES }),
  ]);
  if (!FINAL_DATA_URL.test(original)) throw new Error('Please choose a PNG, JPEG, WebP or GIF image.');
  return { original, preview, name: file.name, size: file.size, type: file.type };
}

/** "my-cozy_crab.final.png" -> "my cozy crab final" (for a new piece's title). */
export function titleFromFileName(name) {
  return String(name || '')
    .replace(/\.[^.]+$/, '')
    .replace(/[-_.]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 120);
}

// --- Device-only portfolio drafts --------------------------------------------
const DRAFT_KEY = (userId) => `crabink:portfolio-drafts:${userId}`;
export const MAX_DEVICE_DRAFTS = 12;
const MAX_DRAFT_CHARS = 3.5 * 1024 * 1024; // keep well inside the ~5 MB storage quota

export function loadDeviceDrafts(userId) {
  try {
    const raw = JSON.parse(window.localStorage.getItem(DRAFT_KEY(userId)) || '[]');
    if (!Array.isArray(raw)) return [];
    return raw
      .filter((d) => d && isDataImage(d.localImage))
      .slice(0, MAX_DEVICE_DRAFTS)
      .map((d) => ({
        title: typeof d.title === 'string' ? d.title.slice(0, 120) : '',
        medium: typeof d.medium === 'string' ? d.medium.slice(0, 60) : '',
        isNsfw: Boolean(d.isNsfw),
        localImage: d.localImage,
      }));
  } catch {
    return [];
  }
}

/**
 * Stores pieces that only have a device image. Returns { saved, dropped }: drafts
 * beyond the count or size budget (or a refusing browser) are reported as dropped.
 */
export function saveDeviceDrafts(userId, samples) {
  const keep = [];
  let chars = 0;
  for (const s of samples) {
    if (keep.length >= MAX_DEVICE_DRAFTS || chars + s.localImage.length > MAX_DRAFT_CHARS) break;
    keep.push({ title: s.title || '', medium: s.medium || '', isNsfw: Boolean(s.isNsfw), localImage: s.localImage });
    chars += s.localImage.length;
  }
  try {
    if (keep.length === 0) window.localStorage.removeItem(DRAFT_KEY(userId));
    else window.localStorage.setItem(DRAFT_KEY(userId), JSON.stringify(keep));
    return { saved: keep.length, dropped: samples.length - keep.length };
  } catch {
    return { saved: 0, dropped: samples.length };
  }
}
