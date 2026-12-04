import React from 'react';

const INK = '#2B1B3D';

/** Two eyes on short stalks: shared by every crab in the parade. */
function Eyes({ y = 18, stalk = 0, color }) {
  return (
    <>
      {stalk > 0 && (
        <path d={`M26 ${y + stalk}v-${stalk}M38 ${y + stalk}v-${stalk}`} stroke={color} strokeWidth="3.5" strokeLinecap="round" />
      )}
      <circle cx="26" cy={y} r="5" fill="#fff" />
      <circle cx="38" cy={y} r="5" fill="#fff" />
      <circle cx="27" cy={y + 0.5} r="2.4" fill={INK} />
      <circle cx="37" cy={y + 0.5} r="2.4" fill={INK} />
    </>
  );
}

/**
 * Four small crabs, drawn once as <symbol>s and reused with <use>, so the
 * parade stays a handful of shapes however many crabs walk by.
 */
function CrabSymbols() {
  return (
    <svg width="0" height="0" className="parade-defs" aria-hidden="true" focusable="false">
      <defs>
        {/* Classic coral crab */}
        <symbol id="parade-coral" viewBox="0 0 64 64">
          <g stroke="#F2622B" strokeWidth="4" strokeLinecap="round" fill="none">
            <path d="M15 43 8 48M18 49l-5 6M49 43l7 5M46 49l5 6M17 34 11 26M47 34l6-8M26 27v-7M38 27v-7" />
          </g>
          <path d="M11 28c-6-2-8-9-4-15l4 6 5-5c3 6 0 13-5 14ZM53 28c6-2 8-9 4-15l-4 6-5-5c-3 6 0 13 5 14Z" fill="#F2622B" />
          <ellipse cx="32" cy="40" rx="19" ry="14" fill="#F2622B" />
          <Eyes />
          <path d="M26 41c3 4 9 4 12 0" stroke={INK} strokeWidth="2.5" strokeLinecap="round" fill="none" />
          <circle cx="20" cy="41" r="2.6" fill="#fff" opacity=".4" />
          <circle cx="44" cy="41" r="2.6" fill="#fff" opacity=".4" />
        </symbol>

        {/* Tiny side-scuttle crab: low, wide, legs splayed */}
        <symbol id="parade-scuttle" viewBox="0 0 64 64">
          <g stroke="#1F9A8E" strokeWidth="3.5" strokeLinecap="round" fill="none">
            <path d="M14 46 5 50M15 50l-8 7M18 52l-5 7M50 46l9 4M49 50l8 7M46 52l5 7M14 42 7 34M50 42l7-8" />
          </g>
          <circle cx="7" cy="32" r="5" fill="#1F9A8E" />
          <circle cx="57" cy="32" r="5" fill="#1F9A8E" />
          <ellipse cx="32" cy="45" rx="21" ry="10" fill="#1F9A8E" />
          <Eyes y={24} stalk={9} color="#1F9A8E" />
          <path d="M28 46c2 2 6 2 8 0" stroke={INK} strokeWidth="2.4" strokeLinecap="round" fill="none" />
        </symbol>

        {/* Happy crab, one claw up in a wave */}
        <symbol id="parade-wave" viewBox="0 0 64 64">
          <g stroke="#7A5BA8" strokeWidth="4" strokeLinecap="round" fill="none">
            <path d="M16 46 9 51M19 51l-5 6M48 46l7 5M45 51l5 6M17 37 11 30M46 36l6-16M26 29v-7M38 29v-7" />
            <path d="M58 6c2 2 3 5 2 8M61 3c3 3 4 8 2 12" strokeWidth="2.2" opacity=".55" />
          </g>
          <path d="M11 32c-6-2-8-9-4-15l4 6 5-5c3 6 0 13-5 14Z" fill="#7A5BA8" />
          <path d="M51 20c-5-3-5-10 0-15l2 7 6-3c1 7-3 12-8 11Z" fill="#7A5BA8" />
          <ellipse cx="32" cy="43" rx="18" ry="13" fill="#7A5BA8" />
          <Eyes y={20} />
          <path d="M25 42c3 6 11 6 14 0Z" fill={INK} />
          <circle cx="20" cy="44" r="2.6" fill="#F7A8C4" opacity=".7" />
          <circle cx="44" cy="44" r="2.6" fill="#F7A8C4" opacity=".7" />
        </symbol>

        {/* Cozy pastel plum crab in a little scarf */}
        <symbol id="parade-cozy" viewBox="0 0 64 64">
          <g stroke="#C487B6" strokeWidth="4" strokeLinecap="round" fill="none">
            <path d="M15 44 8 49M18 50l-5 6M49 44l7 5M46 50l5 6M17 35 11 27M47 35l6-8M26 28v-7M38 28v-7" />
          </g>
          <path d="M11 29c-6-2-8-9-4-15l4 6 5-5c3 6 0 13-5 14ZM53 29c6-2 8-9 4-15l-4 6-5-5c-3 6 0 13 5 14Z" fill="#C487B6" />
          <ellipse cx="32" cy="41" rx="19" ry="14" fill="#C487B6" />
          <path d="M14 33c10 5 26 5 36 0v5c-10 5-26 5-36 0Z" fill="#F7C948" />
          <path d="M40 37l4 11 5-2-3-10Z" fill="#DE9A12" />
          <Eyes y={19} />
          <path d="M27 45c3 3 7 3 10 0" stroke={INK} strokeWidth="2.4" strokeLinecap="round" fill="none" />
        </symbol>
      </defs>
    </svg>
  );
}

const PARADE = [
  ['coral', 92],
  ['scuttle', 64],
  ['wave', 100],
  ['cozy', 84],
];

function ParadeSet({ hidden }) {
  // Two laps of the four crabs per set, so one set is always wider than the hero column.
  return (
    <div className="parade-set" aria-hidden={hidden || undefined}>
      {[...PARADE, ...PARADE].map(([kind, size], i) => (
        <span key={`${kind}-${i}`} className={`parade-crab parade-${kind}`} style={{ '--i': i }}>
          <svg viewBox="0 0 64 64" width={size} height={size} focusable="false">
            <use href={`#parade-${kind}`} />
          </svg>
        </span>
      ))}
    </div>
  );
}

/**
 * The home hero's crab parade: crabs scuttle left to right in a seamless loop
 * (two identical sets slide by exactly one set's width). With reduced motion
 * the crabs simply stand in a row.
 */
export default function CrabParade() {
  return (
    <div className="crab-parade" aria-hidden="true">
      <CrabSymbols />
      <div className="parade-track">
        <ParadeSet />
        <ParadeSet hidden />
      </div>
    </div>
  );
}
