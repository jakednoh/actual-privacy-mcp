import { describe, expect, it } from 'vitest';
import {
  bucketAmount,
  normalizeMerchantKey,
  scrubMerchantText,
} from '../../src/privacy/scrubber.js';

describe('scrubMerchantText', () => {
  it('strips card numbers, bank prefixes, dates, and reference IDs', () => {
    const res = scrubMerchantText(
      'VISA PURCHASE WOOLWORTHS 1234 CARD 4829 14/12/2026 REF:99887766',
    );
    expect(res.isP2P).toBe(false);
    expect(res.scrubbed).not.toContain('4829');
    expect(res.scrubbed).not.toContain('99887766');
    expect(res.scrubbed).not.toContain('14/12/2026');
    expect(res.scrubbed).toContain('WOOLWORTHS');
    expect(res.merchantKey).toBe('woolworths');
  });

  it('redacts emails, phone numbers, IBANs, and NZ/AU bank account numbers', () => {
    const res = scrubMerchantText(
      'ACME HOSTING jane.doe@example.com +64 21 555 1234 12-3456-0123456-00 GB29NWBK60161331926819',
    );
    expect(res.scrubbed).not.toContain('jane.doe@example.com');
    expect(res.scrubbed).not.toContain('555 1234');
    expect(res.scrubbed).not.toContain('12-3456-0123456-00');
    expect(res.scrubbed).not.toContain('GB29NWBK60161331926819');
    expect(res.redactedCategories).toEqual(
      expect.arrayContaining(['email', 'phone', 'bank_account', 'iban']),
    );
  });

  it('redacts P2P transfers completely so personal names never leak', () => {
    const osko = scrubMerchantText('OSKO PAYMENT TO JOHN SMITH RENT SPLIT');
    expect(osko.isP2P).toBe(true);
    expect(osko.scrubbed).toBe('[P2P_TRANSFER]');
    expect(osko.scrubbed).not.toContain('JOHN');

    const zelle = scrubMerchantText('Zelle payment from Sarah Connor');
    expect(zelle.isP2P).toBe(true);
    expect(zelle.scrubbed).toBe('[P2P_TRANSFER]');
  });

  it('applies custom user sensitive patterns', () => {
    const res = scrubMerchantText('METRO PRIVATE_CLINIC CONSULT', [/PRIVATE_CLINIC/i]);
    expect(res.scrubbed).not.toContain('PRIVATE_CLINIC');
    expect(res.scrubbed).toContain('[REDACTED]');
    expect(res.redactedCategories).toContain('custom_pattern');
  });

  it('clusters branches of the same merchant to a shared merchantKey', () => {
    const a = normalizeMerchantKey('WOOLWORTHS #482');
    const b = normalizeMerchantKey('WOOLWORTHS STORE 912');
    const c = normalizeMerchantKey('WOOLWORTHS 1234');
    expect(a).toBe('woolworths');
    expect(b).toBe('woolworths');
    expect(c).toBe('woolworths');
  });

  it('strips leading card numbers cleanly without leaving [CARD] prefix clutter', () => {
    const res = scrubMerchantText('4111-1111-1111-4829 ACME BISTRO LIMITED');
    expect(res.scrubbed).toBe('ACME BISTRO LIMITED');
    expect(res.scrubbed).not.toContain('[CARD]');
    expect(res.redactedCategories).toContain('card_number');
  });

  it('flags pure bank account numbers as account-only transfers', () => {
    const res = scrubMerchantText('12-3456-0123456-00');
    expect(res.scrubbed).toBe('[ACCOUNT]');
    expect(res.isAccountOnly).toBe(true);
    expect(res.merchantKey).toBe('account_transfer');
  });

  it('strips cities, suburbs, and postcodes while preserving countries and compound brand tokens', () => {
    const hotel = scrubMerchantText('GRAND HARBOUR HOTEL AUCKLAND');
    expect(hotel.scrubbed).toBe('GRAND HARBOUR HOTEL');
    expect(hotel.redactedCategories).toContain('location');

    const hotelWithPostcodeAndCountry = scrubMerchantText('GRAND HARBOUR HOTEL AUCKLAND 1010 NZ');
    expect(hotelWithPostcodeAndCountry.scrubbed).toBe('GRAND HARBOUR HOTEL NZ');
    expect(hotelWithPostcodeAndCountry.redactedCategories).toEqual(
      expect.arrayContaining(['location', 'postcode']),
    );

    const auMerchant = scrubMerchantText('ACME COFFEE SYDNEY NSW 2000 AU');
    expect(auMerchant.scrubbed).toBe('ACME COFFEE AU');

    const ukMerchant = scrubMerchantText('PRET A MANGER LONDON SW1A 1AA UK');
    expect(ukMerchant.scrubbed).toBe('PRET A MANGER UK');

    const usMerchant = scrubMerchantText('BLUE BOTTLE SAN FRANCISCO CA 94107 USA');
    expect(usMerchant.scrubbed).toBe('BLUE BOTTLE USA');

    // Compound brand token stays intact while standalone city & IPY* prefix are stripped
    const compound = scrubMerchantText('IPY*SYDNEYCLUB Sydney');
    expect(compound.scrubbed).toBe('SYDNEYCLUB');

    // Custom user-configured locations are stripped too
    const customLoc = scrubMerchantText('LOCAL BAKERY GREY LYNN NZ', [], ['Grey Lynn']);
    expect(customLoc.scrubbed).toBe('LOCAL BAKERY NZ');
    expect(customLoc.redactedCategories).toContain('location');

    // Countries (including Singapore) are preserved
    const sg = scrubMerchantText('SINGAPORE AIRLINES SINGAPORE');
    expect(sg.scrubbed).toBe('SINGAPORE AIRLINES SINGAPORE');
  });
});

describe('bucketAmount', () => {
  it('assigns coarse magnitude buckets and direction', () => {
    expect(bucketAmount(-850, '$')).toEqual({ direction: 'outflow', bucket: '<$15' });
    expect(bucketAmount(-3499, '$')).toEqual({ direction: 'outflow', bucket: '$15-$50' });
    expect(bucketAmount(-12500, '$')).toEqual({ direction: 'outflow', bucket: '$50-$200' });
    expect(bucketAmount(-65000, '$')).toEqual({ direction: 'outflow', bucket: '$200-$1,000' });
    expect(bucketAmount(450000, '$')).toEqual({ direction: 'inflow', bucket: '>$1,000' });
  });
});
