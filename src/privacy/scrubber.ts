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

const BANK_PREFIX_PATTERNS: RegExp[] = [
  /^(visa\s+(debit\s+|credit\s+)?(purchase|card)|eftpos(\s+purchase)?|pos\s+debit|debit\s+card\s+purchase|credit\s+card\s+purchase|direct\s+debit|automatic\s+payment|autopay|card\s+purchase)\s*[-:*]?\s*/i,
  /^(sq\s*\*|tst\s*\*|sp\s+|paypal\s*\*|pp\s*\*|sumup\s*\*|iz\s*\*|zettle\s*\*|stripe\s*\*|windcave\s*\*)\s*/i,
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
];

function collapseWhitespace(value: string): string {
  return value
    .replace(/[\t\r\n]+/g, ' ')
    .replace(/\s{2,}/g, ' ')
    .replace(/^[\s\-:*#|/]+|[\s\-:*#|/]+$/g, '')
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
 * Deterministically scrubs PII, bank boilerplate, and sensitive identifiers from a
 * raw merchant/payee string before it ever reaches an LLM.
 */
export function scrubMerchantText(
  raw: string | null | undefined,
  customPatterns: RegExp[] = [],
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

  // Apply deterministic PII redaction rules
  for (const rule of REDACTION_RULES) {
    const matcher = new RegExp(rule.pattern.source, rule.pattern.flags);
    if (matcher.test(text)) {
      redactedCategories.add(rule.label);
      text = text.replace(rule.pattern, rule.replacement);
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
