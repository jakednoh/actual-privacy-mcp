export const MASKED_INCOME_LABEL = 'Income';

export interface ScrubResult {
  scrubbed: string;
  merchantKey: string;
  isP2P: boolean;
  isAccountOnly: boolean;
  redactedCategories: string[];
}

export interface AmountBucket {
  direction: 'inflow' | 'outflow';
  bucket: string;
}

const P2P_PATTERNS: RegExp[] = [
  /\b(osko|payid|zelle|venmo|cash\s*app|interac\s*e-?transfer|faster\s*payment|revolut\s+to|wise\s+transfer\s+to)\b/i,
  /^(transfer\s+(to|from)|payment\s+(to|from)|direct\s+credit\s+from|p2p\s+)/i,
];

const INCOME_KEYWORD_PATTERN =
  /\b(payroll|salar(?:y|ies)|wages?|dividends?|interest\s+(?:paid|earned|credit)|direct\s+credit|tax\s+refund|ird|inland\s+revenue|ato|irs|hmrc|commissions?|reimbursements?|pensions?|superannuation|kiwisaver|bonus(?:es)?|royalt(?:y|ies)|stipends?|grants?|allowances?|pay\s*run|employer)\b/i;

const BANK_PREFIX_PATTERNS: RegExp[] = [
  /^(visa\s+(debit\s+|credit\s+)?(purchase|card)|eftpos(\s+purchase)?|pos\s+debit|debit\s+card\s+purchase|credit\s+card\s+purchase|direct\s+debit|automatic\s+payment|autopay|card\s+purchase)\s*[-:*]?\s*/i,
  /^(sq\s*\*|tst\s*\*|sp\s+|paypal\s*\*|pp\s*\*|sumup\s*\*|iz\s*\*|zettle\s*\*|stripe\s*\*|windcave\s*\*|ipy\s*\*|wpy\s*\*)\s*/i,
];

const REDACTION_RULES: Array<{ label: string; pattern: RegExp; replacement: string }> = [
  // Emails
  {
    label: 'email',
    pattern: /\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi,
    replacement: '[EMAIL]',
  },
  // URLs with query strings or paths
  {
    label: 'url',
    pattern: /\bhttps?:\/\/[^\s]+/gi,
    replacement: '[URL]',
  },
  // IBAN (15-34 alphanumeric chars, e.g., GB29 NWBK 6016 1331 9268 19 or compact)
  {
    label: 'iban',
    pattern: /\b[A-Z]{2}\d{2}(?:[\s-]?[A-Z0-9]){11,30}\b/g,
    replacement: '[IBAN]',
  },
  // NZ / AU bank account numbers (e.g., 12-3456-0123456-00 or BSB 062-000)
  {
    label: 'bank_account',
    pattern: /\b\d{2}-\d{4}-\d{7}-\d{2,3}\b/g,
    replacement: '[ACCOUNT]',
  },
  {
    label: 'bsb_or_sort',
    pattern: /\b(?:bsb|sort\s*code|routing|acct|account)\s*[:#-]?\s*\d[\d\s-]{4,18}\d\b/gi,
    replacement: '[ACCOUNT]',
  },
  // Masked or partial card numbers (*1234, XXXX-1234, 4111****1111, CARD 4829) — stripped cleanly
  {
    label: 'card_number',
    pattern: /\b(?:\d{4}[\s*-]?){3}\d{4}\b/g,
    replacement: '',
  },
  {
    label: 'masked_card',
    pattern: /(?:\b(?:card|ending\s+in|xx+|x{2,}|\*{2,})\s*[-#:]?\s*\d{4}\b|\*\d{4}\b)/gi,
    replacement: '',
  },
  // Phone numbers (international or local with separators)
  {
    label: 'phone',
    pattern: /(?:\+\d{1,3}[\s.-]?)?(?:\(\d{2,4}\)[\s.-]?|\b\d{2,4}[\s.-])\d{3,4}[\s.-]\d{3,4}\b/g,
    replacement: '[PHONE]',
  },
  // Inline transaction dates (YYYY-MM-DD, DD/MM/YYYY, DD/MM/YY, 14DEC)
  {
    label: 'date',
    pattern: /\b(?:\d{4}-\d{2}-\d{2}|\d{1,2}\/\d{1,2}(?:\/\d{2,4})?|\d{1,2}(?:JAN|FEB|MAR|APR|MAY|JUN|JUL|AUG|SEP|OCT|NOV|DEC)\d{0,4})\b/gi,
    replacement: '',
  },
  // Reference / Authorization / Receipt codes
  {
    label: 'reference_code',
    pattern: /\b(?:ref|auth|txn|tx|inv|invoice|order|ord|receipt|rcpt|trace|appr|id)\s*[:#-]?\s*[A-Z0-9-]{4,}\b/gi,
    replacement: '',
  },
  // Long standalone numeric IDs (6+ digits)
  {
    label: 'long_number',
    pattern: /\b#?\d{6,}\b/g,
    replacement: '',
  },
  // Explicit postcode / ZIP labels
  {
    label: 'postcode',
    pattern: /\b(?:post\s*code|postal\s*code|zip(?:\s*code)?)\s*[:#-]?\s*[A-Z0-9-]{3,10}\b/gi,
    replacement: '',
  },
  // UK alphanumeric postcodes (e.g., SW1A 1AA, EC1A 1BB)
  {
    label: 'postcode',
    pattern: /\b(?:GIR\s+0AA|[A-Z]{1,2}\d[A-Z\d]?\s+\d[A-Z]{2})\b/gi,
    replacement: '',
  },
  // Canadian postal codes (e.g., M5V 2T6)
  {
    label: 'postcode',
    pattern: /\b[ABCEGHJ-NPRSTVXY]\d[ABCEGHJ-NPRSTV-Z]\s+\d[ABCEGHJ-NPRSTV-Z]\d\b/gi,
    replacement: '',
  },
  // US State + ZIP or ZIP+4 (case-sensitive state codes to avoid common English words)
  {
    label: 'postcode',
    pattern:
      /\b(?:(?:AL|AK|AZ|AR|CA|CO|CT|DE|DC|FL|GA|HI|ID|IL|IN|IA|KS|KY|LA|ME|MD|MA|MI|MN|MS|MT|NE|NV|NH|NJ|NM|NY|NC|ND|OH|OK|OR|PA|RI|SC|SD|TN|TX|UT|VT|VA|WA|WV|WI|WY)\s+\d{5}(?:-\d{4})?|\d{5}-\d{4})\b/g,
    replacement: '',
  },
  // AU State + 4-digit postcode (e.g., NSW 2000, VIC 3000)
  {
    label: 'postcode',
    pattern: /\b(?:NSW|VIC|QLD|WA|SA|TAS|ACT|NT)\s+\d{4}\b/gi,
    replacement: '',
  },
];

// Trailing 4-digit (NZ/AU) or 5-digit (US/EU) postcodes, excluding store/branch numbers (#1234, STORE 1234).
// Country names and ISO codes (NZ, NZL, AU, AUS, US, USA, UK, GB, etc.) are intentionally preserved.
const TRAILING_POSTCODE_PATTERNS: RegExp[] = [
  /(?<!(?:#|store|branch|shop|unit|no\.?)\s*)\b\d{5}\b(?=\s*,?\s*(?:US|USA|United\s+States|DE|FR|ES|IT)?\s*$)/gi,
  /(?<!(?:#|store|branch|shop|unit|no\.?)\s*)\b\d{4}\b(?=\s*,?\s*(?:NZ|NZL|New\s+Zealand|AU|AUS|Australia)?\s*$)/gi,
];

// Curated city & suburb list (excludes sovereign countries / city-states like Singapore so countries stay intact)
const DEFAULT_CITY_NAMES: string[] = [
  // New Zealand cities & major suburbs
  'PALMERSTON NORTH',
  'MOUNT MAUNGANUI',
  'MOUNT WELLINGTON',
  'MT WELLINGTON',
  'MT MAUNGANUI',
  'NEW PLYMOUTH',
  'CHRISTCHURCH',
  'INVERCARGILL',
  'NORTH SHORE',
  'SYLVIA PARK',
  'MOUNT ALBERT',
  'LOWER HUTT',
  'UPPER HUTT',
  'QUEENSTOWN',
  'WELLINGTON',
  'BROWNS BAY',
  'MOUNT EDEN',
  'BIRKENHEAD',
  'SILVERDALE',
  'WHANGAREI',
  'WHAKATANE',
  'MASTERTON',
  'HENDERSON',
  'NEWMARKET',
  'PAKURANGA',
  'DEVONPORT',
  'GLENFIELD',
  'NORTHCOTE',
  'ELLERSLIE',
  'RICCARTON',
  'ADDINGTON',
  'AUCKLAND',
  'HAMILTON',
  'TAURANGA',
  'GISBORNE',
  'BLENHEIM',
  'PUKEKOHE',
  'PAPAKURA',
  'TAKAPUNA',
  'PONSONBY',
  'ONEHUNGA',
  'WESTGATE',
  'NEW LYNN',
  'MT ALBERT',
  'FRANKTON',
  'HASTINGS',
  'DUNEDIN',
  'ROTORUA',
  'MANUKAU',
  'PARNELL',
  'REMUERA',
  'PENROSE',
  'MILFORD',
  'PAPANUI',
  'MT EDEN',
  'CAMBRIDGE',
  'NAPIER',
  'NELSON',
  'TIMARU',
  'ALBANY',
  'BOTANY',
  'HOWICK',
  'PETONE',
  'WANAKA',
  'TAUPO',
  'LEVIN',
  'EPSOM',
  'OREWA',
  'PORIRUA',
  // Australia cities & major suburbs
  'SUNSHINE COAST',
  'SURRY HILLS',
  'WOLLONGONG',
  'TOWNSVILLE',
  'PARRAMATTA',
  'GOLD COAST',
  'FREMANTLE',
  'MELBOURNE',
  'NEWCASTLE',
  'SOUTHBANK',
  'CHATSWOOD',
  'BRISBANE',
  'ADELAIDE',
  'CANBERRA',
  'ST KILDA',
  'GEELONG',
  'FITZROY',
  'SYDNEY',
  'HOBART',
  'DARWIN',
  'CAIRNS',
  'PERTH',
  'BONDI',
  // Major global cities (countries are intentionally preserved)
  'RIO DE JANEIRO',
  'SAN FRANCISCO',
  'KUALA LUMPUR',
  'BUENOS AIRES',
  'JOHANNESBURG',
  'LOS ANGELES',
  'MEXICO CITY',
  'COPENHAGEN',
  'MANCHESTER',
  'BIRMINGHAM',
  'WASHINGTON',
  'AMSTERDAM',
  'ROTTERDAM',
  'BARCELONA',
  'STOCKHOLM',
  'FRANKFURT',
  'MELBOURNE',
  'EDINBURGH',
  'VANCOUVER',
  'SAO PAULO',
  'GUANGZHOU',
  'BENGALURU',
  'BANGALORE',
  'ABU DHABI',
  'CAPE TOWN',
  'RAROTONGA',
  'LAS VEGAS',
  'MANHATTAN',
  'NEW YORK',
  'BROOKLYN',
  'MONTREAL',
  'HELSINKI',
  'YOKOHAMA',
  'SHANGHAI',
  'SHENZHEN',
  'ISTANBUL',
  'SANTIAGO',
  'HONOLULU',
  'TORONTO',
  'CALGARY',
  'CHICAGO',
  'SEATTLE',
  'GLASGOW',
  'BANGKOK',
  'JAKARTA',
  'BEIJING',
  'INCHEON',
  'LONDON',
  'DUBLIN',
  'BOSTON',
  'AUSTIN',
  'OTTAWA',
  'BERLIN',
  'MUNICH',
  'MADRID',
  'ZURICH',
  'GENEVA',
  'VIENNA',
  'PRAGUE',
  'TAIPEI',
  'MANILA',
  'MUMBAI',
  'MIAMI',
  'PARIS',
  'MILAN',
  'TOKYO',
  'OSAKA',
  'KYOTO',
  'SEOUL',
  'BUSAN',
  'DELHI',
  'DUBAI',
  'ROME',
  'OSLO',
  'BALI',
  'DOHA',
  'NADI',
  'SUVA',
];

function escapeRegexLiteral(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function buildLocationRegex(locations: string[]): RegExp | null {
  const unique = [...new Set(locations.map((loc) => loc.trim()).filter((loc) => loc.length >= 2))];
  if (unique.length === 0) return null;
  unique.sort((a, b) => b.length - a.length);
  const alternation = unique.map((loc) => escapeRegexLiteral(loc).replace(/\s+/g, '\\s+')).join('|');
  return new RegExp(`\\b(?:${alternation})\\b`, 'gi');
}

const DEFAULT_CITY_REGEX = buildLocationRegex(DEFAULT_CITY_NAMES);

/**
 * Checks whether raw merchant/payee text strongly signals an income/payroll source.
 */
export function isIncomeKeywordText(raw: string | null | undefined): boolean {
  if (!raw) return false;
  return INCOME_KEYWORD_PATTERN.test(raw);
}

function collapseWhitespace(value: string): string {
  return value
    .replace(/[\t\r\n]+/g, ' ')
    .replace(/\s*,\s*(?:,\s*)*/g, ', ')
    .replace(/\s{2,}/g, ' ')
    .replace(/^[\s,\-:*#|/]+|[\s,\-:*#|/]+$/g, '')
    .trim();
}

/**
 * Derives a stable, lowercase clustering key for a scrubbed merchant string.
 * Strips trailing store/branch numbers and placeholder tags so recurring visits
 * to different branches of the same merchant group cleanly.
 */
export function normalizeMerchantKey(scrubbed: string): string {
  const withoutPlaceholders = scrubbed
    .replace(/\[[A-Z0-9_]+\]/g, ' ')
    // Strip store/branch numbers like "#482", "STORE 12", or trailing 3-5 digit codes
    .replace(/(?:\b(?:store|branch|shop|unit|no\.?)|#)\s*\d{1,6}\b/gi, ' ')
    .replace(/[^a-z0-9\s&'.-]/gi, ' ')
    .trim()
    .replace(/\s+\d{3,5}$/g, '')
    .toLowerCase();

  return collapseWhitespace(withoutPlaceholders) || 'unknown';
}

/**
 * Deterministically scrubs PII, bank boilerplate, cities/suburbs, postcodes, and
 * sensitive identifiers from a raw merchant/payee string before it ever reaches an LLM.
 * Country names and ISO codes (e.g. NZ, AU, US, UK) are intentionally preserved.
 */
export function scrubMerchantText(
  raw: string | null | undefined,
  customPatterns: RegExp[] = [],
  customLocations: string[] = [],
): ScrubResult {
  const original = (raw ?? '').trim();
  if (!original) {
    return {
      scrubbed: 'UNKNOWN_MERCHANT',
      merchantKey: 'unknown',
      isP2P: false,
      isAccountOnly: false,
      redactedCategories: [],
    };
  }

  const redactedCategories = new Set<string>();

  // Check P2P transfer patterns first so personal names are never exposed
  for (const pattern of P2P_PATTERNS) {
    if (pattern.test(original)) {
      return {
        scrubbed: '[P2P_TRANSFER]',
        merchantKey: 'p2p_transfer',
        isP2P: true,
        isAccountOnly: false,
        redactedCategories: ['p2p_transfer'],
      };
    }
  }

  let text = original;

  // Apply custom user-supplied sensitive patterns first
  for (const pattern of customPatterns) {
    const safePattern = new RegExp(
      pattern.source,
      pattern.flags.includes('g') ? pattern.flags : `${pattern.flags}g`,
    );
    if (safePattern.test(text)) {
      redactedCategories.add('custom_pattern');
      text = text.replace(safePattern, '[REDACTED]');
    }
  }

  // Strip noisy bank/card-network boilerplate prefixes
  for (const prefix of BANK_PREFIX_PATTERNS) {
    text = text.replace(prefix, '');
  }

  // Apply deterministic PII & structured postcode redaction rules
  for (const rule of REDACTION_RULES) {
    const matcher = new RegExp(rule.pattern.source, rule.pattern.flags);
    if (matcher.test(text)) {
      redactedCategories.add(rule.label);
      text = text.replace(rule.pattern, rule.replacement);
    }
  }

  // Strip standalone city & suburb names (countries are preserved)
  const customLocationRegex = buildLocationRegex(customLocations);
  for (const locRegex of [customLocationRegex, DEFAULT_CITY_REGEX]) {
    if (!locRegex) continue;
    const matcher = new RegExp(locRegex.source, locRegex.flags);
    if (matcher.test(text)) {
      redactedCategories.add('location');
      text = text.replace(matcher, ' ');
    }
  }

  // Strip trailing 4-digit / 5-digit postcodes (including any exposed after city stripping)
  text = collapseWhitespace(text);
  for (const postcodeRe of TRAILING_POSTCODE_PATTERNS) {
    const matcher = new RegExp(postcodeRe.source, postcodeRe.flags);
    if (matcher.test(text)) {
      redactedCategories.add('postcode');
      text = collapseWhitespace(text.replace(matcher, ' '));
    }
  }

  const scrubbed = collapseWhitespace(text) || 'UNKNOWN_MERCHANT';
  const isAccountOnly = /^(\[(?:ACCOUNT|IBAN)\]\s*)+$/i.test(scrubbed);
  const merchantKey = isAccountOnly ? 'account_transfer' : normalizeMerchantKey(scrubbed);

  return {
    scrubbed,
    merchantKey,
    isP2P: false,
    isAccountOnly,
    redactedCategories: [...redactedCategories],
  };
}

/**
 * Replaces an exact integer-cent amount with direction + coarse magnitude bucket.
 */
export function bucketAmount(amountCents: number, currencySymbol = '$'): AmountBucket {
  const direction: 'inflow' | 'outflow' = amountCents >= 0 ? 'inflow' : 'outflow';
  const absDollars = Math.abs(amountCents) / 100;

  let bucket: string;
  if (absDollars < 15) {
    bucket = `<${currencySymbol}15`;
  } else if (absDollars < 50) {
    bucket = `${currencySymbol}15-${currencySymbol}50`;
  } else if (absDollars < 200) {
    bucket = `${currencySymbol}50-${currencySymbol}200`;
  } else if (absDollars < 1000) {
    bucket = `${currencySymbol}200-${currencySymbol}1,000`;
  } else {
    bucket = `>${currencySymbol}1,000`;
  }

  return { direction, bucket };
}

/** Formats integer cents as a human-readable currency string. */
export function formatCurrency(amountCents: number, currencySymbol = '$'): string {
  const sign = amountCents < 0 ? '-' : '';
  const abs = (Math.abs(amountCents) / 100).toLocaleString('en-US', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
  return `${sign}${currencySymbol}${abs}`;
}

/** Converts a decimal currency amount (e.g., 42.50) to Actual Budget integer cents (4250). */
export function dollarsToCents(amount: number): number {
  return Math.round(amount * 100);
}
