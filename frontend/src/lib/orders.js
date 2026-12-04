// Friendly wording for the contract's order enums (docs/openapi.json).

export const ORDER_STATUS = {
  PENDING_DEPOSIT: { label: 'Waiting for deposit', chip: 'chip-gold' },
  SKETCH_REVIEW: { label: 'Sketch stage', chip: 'chip-peach' },
  IN_PROGRESS: { label: 'In progress', chip: 'chip-violet' },
  AWAITING_FINAL_PAYMENT: { label: 'Waiting for final payment', chip: 'chip-primary' },
  COMPLETED: { label: 'Completed', chip: 'chip-success' },
  DISPUTED: { label: 'In dispute', chip: 'chip-error' },
  CANCELLED: { label: 'Cancelled', chip: 'chip-error' },
};

export const statusLabel = (status) => ORDER_STATUS[status]?.label || status;
export const statusChip = (status) => ORDER_STATUS[status]?.chip || 'chip-violet';

export const UPDATE_TYPES = {
  SKETCH: 'Sketch',
  WIP_PROGRESS: 'Work in progress',
  BONUS_WIP: 'Bonus peek',
  REVISION_NOTE: 'Revision note',
};

/** The API accepts new updates in these statuses (plus the artist's initial sketch while PENDING_DEPOSIT). */
export const ACTIVE_STATUSES = ['SKETCH_REVIEW', 'IN_PROGRESS'];
/** The API accepts POST /api/orders/{id}/dispute only in these statuses. */
export const DISPUTABLE_STATUSES = ['SKETCH_REVIEW', 'IN_PROGRESS', 'AWAITING_FINAL_PAYMENT'];

export const DISPUTE_REASONS = {
  QUALITY_MISMATCH: 'The work does not match the brief',
  MISSED_UPDATE_DEADLINE: 'An update deadline was missed',
  MISSED_COMPLETION_DEADLINE: 'The completion date was missed',
  UNRESPONSIVE_PARTY: 'The other person stopped responding',
  SCOPE_CREEP: 'More work was asked for than agreed',
  UNAUTHORIZED_USE: 'Art used without permission',
  PAYMENT_ISSUE: 'A problem with a payment',
  OTHER: 'Something else',
};

export const DISPUTE_STATUS = {
  OPEN: { label: 'Open, waiting for the Crab Court', chip: 'chip-gold' },
  UNDER_REVIEW: { label: 'The Crab Court is reviewing it', chip: 'chip-violet' },
  RESOLVED_REFUND: { label: 'Resolved: refunded', chip: 'chip-success' },
  RESOLVED_PARTIAL_REFUND: { label: 'Resolved: partly refunded', chip: 'chip-success' },
  RESOLVED_RELEASE_TO_ARTIST: { label: 'Resolved: paid to the artist', chip: 'chip-success' },
  DISMISSED: { label: 'Closed without changes', chip: 'chip-peach' },
};

const dollars = (cents) => `$${(Number(cents) / 100).toFixed(2)}`;
const STAGE_NAMES = { DEPOSIT: 'deposit', FINAL: 'final payment' };

/**
 * Where a Crab Court refund goes: the way each stage was paid (docs/openapi.json
 * DisputeRefund.destination). Card refunds never touch the CrabInk balance.
 */
export const REFUND_DESTINATION = {
  CARD: { short: 'Refunded to card', phrase: 'back to the card that paid' },
  ACCOUNT_FUNDS: { short: 'Refunded to CrabInk balance', phrase: 'back to the CrabInk balance' },
};

/** "$50.00 deposit back to the card that paid" … one line per refunded stage. */
export function refundLines(refunds = []) {
  return refunds.map((r) => `${dollars(r.amountCents)} ${STAGE_NAMES[r.stage] || r.stage} ${REFUND_DESTINATION[r.destination]?.phrase || ''}`.trim());
}

export const refundTotal = (refunds = []) => refunds.reduce((sum, r) => sum + r.amountCents, 0);

export function formatWhen(iso, fallback = 'Not set yet') {
  if (!iso) return fallback;
  return new Date(iso).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
}

/**
 * The API refuses a switch to seller-only (409, details on "sellerOnly") while the
 * account still has open purchases. Returns friendly reasons, or [] for other errors.
 */
const SELLER_ONLY_REASONS = {
  UNPAID_DEPOSIT: 'You have orders waiting for a deposit. Cancel those unpaid orders first.',
  AWAITING_FULL_PAYMENT: 'You have orders in progress after the deposit. Wait until they are finished and paid in full.',
  ACTIVE_DISPUTE: 'One of your orders has a dispute with the Crab Court. Wait until it is resolved.',
};
export function sellerOnlyBlockReasons(err) {
  if (err?.status !== 409 || !Array.isArray(err.details)) return [];
  return err.details
    .filter((d) => d?.field === 'sellerOnly' && typeof d.issue === 'string')
    .map((d) => {
      const code = d.issue.split(':')[0];
      return SELLER_ONLY_REASONS[code] || d.issue;
    });
}
