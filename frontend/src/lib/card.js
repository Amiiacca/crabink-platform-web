// Helpers for the demo checkout. The full card number and CVV never leave the
// browser: payments send a generated reference, and saving a card sends only
// its metadata (brand, type, last four digits, expiry, name on card).

export const TEST_CARD = { number: '4242 4242 4242 4242', cvv: '123' };

export const digitsOnly = (value) => String(value).replace(/\D/g, '');

export const BRAND_LABELS = {
  VISA: 'Visa',
  MASTERCARD: 'Mastercard',
  AMEX: 'American Express',
  DISCOVER: 'Discover',
  OTHER: 'Card',
};

// Accepted lengths per brand. Anything we cannot recognise may be 13–19 digits.
const LENGTHS = {
  VISA: [13, 16],
  MASTERCARD: [16],
  AMEX: [15],
  DISCOVER: [16],
  OTHER: [13, 14, 15, 16, 17, 18, 19],
};

/** Card brand from the leading digits (IIN ranges); 'OTHER' when unknown. */
export function detectBrand(number) {
  const d = digitsOnly(number);
  if (/^4/.test(d)) return 'VISA';
  if (/^3[47]/.test(d)) return 'AMEX';
  if (/^5[1-5]/.test(d)) return 'MASTERCARD';
  const first4 = Number(d.slice(0, 4));
  if (d.length >= 4 && first4 >= 2221 && first4 <= 2720) return 'MASTERCARD';
  if (/^(6011|65|64[4-9])/.test(d)) return 'DISCOVER';
  return 'OTHER';
}

const maxLength = (brand) => Math.max(...LENGTHS[brand]);

/** "4242424242424242" -> "4242 4242 4242 4242"; Amex as 4-6-5. Extra digits are dropped. */
export function formatCardNumber(value) {
  const raw = digitsOnly(value);
  const brand = detectBrand(raw);
  const digits = raw.slice(0, maxLength(brand));
  if (brand === 'AMEX') {
    return [digits.slice(0, 4), digits.slice(4, 10), digits.slice(10)].filter(Boolean).join(' ');
  }
  return digits.replace(/(\d{4})(?=\d)/g, '$1 ');
}

/** Longest formatted value for this brand, e.g. 19 for "4242 4242 4242 4242". */
export function cardInputMaxLength(number) {
  const brand = detectBrand(number);
  const digits = maxLength(brand);
  return brand === 'AMEX' ? digits + 2 : digits + Math.floor((digits - 1) / 4);
}

/** "1228" -> "12/28"; a lone first digit above 1 becomes "0N/". */
export function formatExpiry(value) {
  let digits = digitsOnly(value).slice(0, 4);
  if (digits.length === 1 && digits > '1') digits = `0${digits}`;
  return digits.length > 2 ? `${digits.slice(0, 2)}/${digits.slice(2)}` : digits;
}

/** Security code length: 4 on the front for American Express, otherwise 3. */
export const cvvLength = (number) => (detectBrand(number) === 'AMEX' ? 4 : 3);

export function passesLuhn(number) {
  const digits = digitsOnly(number);
  let sum = 0;
  for (let i = 0; i < digits.length; i += 1) {
    let d = Number(digits[digits.length - 1 - i]);
    if (i % 2 === 1) {
      d *= 2;
      if (d > 9) d -= 9;
    }
    sum += d;
  }
  return digits.length > 0 && sum % 10 === 0;
}

function lengthMessage(brand) {
  const lengths = LENGTHS[brand];
  if (brand === 'OTHER') return 'Card numbers have 13 to 19 digits.';
  const list = lengths.length === 1 ? `${lengths[0]}` : `${lengths.slice(0, -1).join(', ')} or ${lengths[lengths.length - 1]}`;
  return `${BRAND_LABELS[brand]} numbers have ${list} digits.`;
}

const LUHN_MESSAGE = 'That card number does not look right. Check for a typo.';

/**
 * Live feedback while typing: { brand, state, message }, where state is
 * 'empty' | 'typing' | 'valid' | 'invalid'. A number is judged once it reaches
 * a length its brand can have and no longer digits are possible.
 */
export function cardNumberStatus(number) {
  const digits = digitsOnly(number);
  const brand = detectBrand(digits);
  if (!digits) return { brand, state: 'empty', message: '' };
  const lengths = LENGTHS[brand];
  const complete = digits.length >= maxLength(brand);
  if (!lengths.includes(digits.length) || (!complete && !passesLuhn(digits))) {
    return { brand, state: 'typing', message: '' };
  }
  if (!passesLuhn(digits)) return { brand, state: 'invalid', message: LUHN_MESSAGE };
  return { brand, state: 'valid', message: `${BRAND_LABELS[brand]} number looks good.` };
}

const parseExpiry = (expiry) => {
  const match = /^(\d{2})\/(\d{2})$/.exec(expiry);
  return match ? { month: Number(match[1]), year: 2000 + Number(match[2]) } : null;
};

/** Returns { field: message } for every problem; an empty object means valid. */
export function validateCard({ name, number, expiry, cvv }, now = new Date()) {
  const errors = {};
  const cleanName = name.trim();
  if (cleanName.length < 2) errors.name = 'Enter the name shown on the card.';
  else if (!/^[\p{L}][\p{L} .'-]*$/u.test(cleanName)) errors.name = 'Use letters, spaces, dots, hyphens or apostrophes.';

  const digits = digitsOnly(number);
  const brand = detectBrand(digits);
  if (!digits) errors.number = 'Enter the card number.';
  else if (!LENGTHS[brand].includes(digits.length)) errors.number = lengthMessage(brand);
  else if (!passesLuhn(digits)) errors.number = LUHN_MESSAGE;

  const exp = parseExpiry(expiry);
  if (!exp || exp.month < 1 || exp.month > 12) {
    errors.expiry = 'Use MM/YY, for example 08/29.';
  } else {
    const thisYear = now.getFullYear();
    const thisMonth = now.getMonth() + 1;
    if (exp.year < thisYear || (exp.year === thisYear && exp.month < thisMonth)) errors.expiry = 'This card has expired.';
    else if (exp.year > thisYear + 20) errors.expiry = 'Check the year on the card.';
  }

  const need = brand === 'AMEX' ? 4 : 3;
  if (!new RegExp(`^\\d{${need}}$`).test(cvv)) {
    errors.cvv = need === 4 ? 'The 4 digits on the front of the card.' : 'The 3 digits on the back of the card.';
  }
  return errors;
}

/**
 * What "Save this card" sends: metadata only. The full number and CVV are
 * deliberately not part of this object (the API rejects them anyway).
 */
export function toSavedCardPayload({ name, number, expiry }, cardType) {
  const digits = digitsOnly(number);
  const exp = parseExpiry(expiry);
  return {
    cardType: cardType === 'debit' ? 'DEBIT' : 'CREDIT',
    brand: detectBrand(digits),
    last4: digits.slice(-4),
    expMonth: exp.month,
    expYear: exp.year,
    cardholderName: name.trim(),
  };
}

/**
 * A card entered for one top-up (docs/openapi.json TopUpCard): the same metadata
 * as a saved card, without the name. Never the number or the CVV.
 */
export function toTopUpCard(card, cardType) {
  const { cardholderName: _name, ...meta } = toSavedCardPayload(card, cardType);
  return meta;
}

/** A saved card's expiry has passed (it stays valid through its last month). */
export function isSavedCardExpired({ expMonth, expYear }, now = new Date()) {
  const y = now.getFullYear();
  const m = now.getMonth() + 1;
  return expYear < y || (expYear === y && expMonth < m);
}

/** "Visa •••• 4242" */
export const savedCardLabel = (m) => `${BRAND_LABELS[m.brand] || 'Card'} •••• ${m.last4}`;

function randomCode(length) {
  const alphabet = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
  const bytes = new Uint8Array(length);
  if (window.crypto?.getRandomValues) window.crypto.getRandomValues(bytes);
  else for (let i = 0; i < length; i += 1) bytes[i] = Math.floor(Math.random() * 256);
  return Array.from(bytes, (b) => alphabet[b % alphabet.length]).join('');
}

/** e.g. "CRAB-DEMO-DEP-7K2M9QXA" (fits the contract's 4–128 characters). */
export function makePaymentReference(milestone) {
  const tag = { deposit: 'DEP', final: 'FIN', topup: 'TOP' }[milestone] || 'FIN';
  return `CRAB-DEMO-${tag}-${randomCode(8)}`;
}

/** One key per checkout, so a retried submit is recognisable as the same payment. */
export function makeIdempotencyKey(orderId, milestone) {
  return `${milestone === 'deposit' ? 'dep' : 'fin'}_${String(orderId).slice(0, 8)}_${randomCode(12)}`;
}
