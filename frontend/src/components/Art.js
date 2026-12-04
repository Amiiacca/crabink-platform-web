import React, { useEffect, useState } from 'react';
import { PRESETS } from '../lib/identity';
import { safeHttpUrl, safeImageSrc } from '../lib/url';

export function Crab({ shell = '#F2622B', size = 32 }) {
  return (
    <svg viewBox="0 0 64 64" width={size} height={size} aria-hidden="true" focusable="false">
      <g stroke={shell} strokeWidth="4" strokeLinecap="round" fill="none">
        <path d="M15 43 8 48M18 49l-5 6M49 43l7 5M46 49l5 6" />
        <path d="M17 34 11 26M47 34l6-8" />
        <path d="M26 27v-7M38 27v-7" />
      </g>
      <path d="M11 28c-6-2-8-9-4-15l4 6 5-5c3 6 0 13-5 14ZM53 28c6-2 8-9 4-15l-4 6-5-5c-3 6 0 13 5 14Z" fill={shell} />
      <ellipse cx="32" cy="40" rx="19" ry="14" fill={shell} />
      <circle cx="26" cy="18" r="5" fill="#fff" />
      <circle cx="38" cy="18" r="5" fill="#fff" />
      <circle cx="27" cy="18.5" r="2.4" fill="#2B1B3D" />
      <circle cx="37" cy="18.5" r="2.4" fill="#2B1B3D" />
      <path d="M26 41c3 4 9 4 12 0" stroke="#2B1B3D" strokeWidth="2.5" strokeLinecap="round" fill="none" />
      <circle cx="20" cy="41" r="2.6" fill="#fff" opacity=".4" />
      <circle cx="44" cy="41" r="2.6" fill="#fff" opacity=".4" />
    </svg>
  );
}

/** Profile picture. Without a chosen avatar it shows a crab picked from the user's name. */
export function Avatar({ avatar, name = '', size = 40 }) {
  const [broken, setBroken] = useState(false);
  let src = null;
  if (avatar?.kind === 'url') src = safeHttpUrl(avatar.value);
  if (avatar?.kind === 'upload') src = avatar.value;
  useEffect(() => setBroken(false), [src]);

  const seed = [...name].reduce((sum, ch) => sum + ch.charCodeAt(0), 0);
  const preset = PRESETS.find((p) => avatar?.kind === 'preset' && p.id === avatar.value)
    || PRESETS[seed % PRESETS.length];
  return (
    <span className="avatar" style={{ width: size, height: size, background: preset.bg }}>
      {src && !broken
        ? <img src={src} alt="" referrerPolicy="no-referrer" onError={() => setBroken(true)} />
        : <Crab shell={preset.shell} size={Math.round(size * 0.74)} />}
    </span>
  );
}

/** Artwork with an illustrated fallback when there is no image or it fails to load. */
export function Artwork({ src, alt = '' }) {
  const [broken, setBroken] = useState(false);
  const safe = src ? safeImageSrc(src) : null;
  useEffect(() => setBroken(false), [safe]);
  if (!safe || broken) {
    return <span className="art-fallback"><Crab shell="#FFF6E9" size={72} /></span>;
  }
  return (
    <img src={safe} alt={alt} loading="lazy" referrerPolicy="no-referrer" onError={() => setBroken(true)} />
  );
}

const ICONS = {
  brush: <><path d="M44 10 22 31l8 8 20-22c4-4-2-11-6-7Z" /><path d="M20 34c-7 1-6 9-12 12 8 5 19 2 19-6Z" /></>,
  face: <><circle cx="30" cy="30" r="20" /><path d="M11 26c9 2 16-2 19-9 4 6 10 9 19 8M22 33v2M38 33v2M25 41c3 3 7 3 10 0" /></>,
  cube: <path d="m30 8 19 11v22L30 52 11 41V19ZM30 30v22M30 30l19-11M30 30 11 19" />,
  smile: <><circle cx="27" cy="33" r="18" /><path d="M20 29v2M34 29v2M18 38c4 7 14 7 18 0M48 7l2 5 5 2-5 2-2 5-2-5-5-2 5-2Z" /></>,
  person: <><circle cx="30" cy="18" r="10" /><path d="M11 51c1-13 8-19 19-19s18 6 19 19ZM25 33l5 7 5-7" /></>,
  star: <path d="m30 8 6 14 15 2-11 10 3 15-13-7-13 7 3-15L9 24l15-2Z" />,
  sheet: <><path d="M12 8h25l11 11v33H12ZM37 8v11h11" /><circle cx="24" cy="27" r="5" /><path d="M17 44c1-9 13-9 14 0M36 31h6M36 38h6" /></>,
  play: <><path d="M9 14h42v33H9ZM9 23h42M18 14l-4 9M31 14l-4 9M44 14l-4 9" /><path d="m26 29 10 6-10 6Z" /></>,
  pixel: <path d="M18 10h24v8h8v24h-8v8H18v-8h-8V18h8ZM22 24h5v5h-5ZM34 24h5v5h-5ZM22 38h17" />,
  sticker: <><path d="M14 10h32a4 4 0 0 1 4 4v22L36 50H14a4 4 0 0 1-4-4V14a4 4 0 0 1 4-4Z" /><path d="M50 36H40a4 4 0 0 0-4 4v10M20 23v2M34 23v2M20 33c4 4 10 4 14 0" /></>,
};

export function CategoryIcon({ name }) {
  return (
    <svg
      viewBox="0 0 60 60"
      aria-hidden="true"
      focusable="false"
      fill="rgba(255,255,255,.22)"
      stroke="#fff"
      strokeWidth="2.6"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      {ICONS[name]}
    </svg>
  );
}
