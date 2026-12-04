/**
 * Whether an artist takes new orders right now (ArtistSummary/ArtistDetail
 * `openForCommissions`): their own switch, and room under their auto-close
 * limit. Falls back to the switch for data cached before the field existed.
 */
export function isOpenForCommissions(artist) {
  if (!artist) return false;
  return Boolean(artist.openForCommissions ?? artist.acceptingCommissions);
}

/** Open by their switch but closed by the auto-close limit. */
export function isAtCommissionLimit(artist) {
  return Boolean(artist?.acceptingCommissions) && !isOpenForCommissions(artist);
}
