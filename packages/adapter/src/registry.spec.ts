import { createAdapter, findAdapters, listAdapters, registerAdapter } from './registry';
import { ConfigError, NotSupportedError } from './common/errors';
import { JeevesAdapter } from './jeeves/jeeves-adapter';
import { minorToDecimalString, decimalToMinor } from './common/utils';

describe('adapter registry', () => {
  it('lists every built-in provider', () => {
    expect(listAdapters().map((m) => m.key)).toEqual(
      expect.arrayContaining(['sandbox', 'flutterwave', 'bridge', 'nuvion', 'sokin', 'jeeves']),
    );
  });

  it('creates adapters by key', () => {
    expect(createAdapter('bridge', { apiKey: 'k' }).key).toBe('bridge');
    expect(createAdapter('nuvion', { apiKey: 'k' }).key).toBe('nuvion');
    expect(createAdapter('sokin', { clientId: 'a', clientSecret: 'b' }).key).toBe('sokin');
    expect(createAdapter('flutterwave', { secretKey: 'FLWSECK_TEST-x' }).key).toBe('flutterwave');
    expect(createAdapter('jeeves').key).toBe('jeeves');
    expect(() => createAdapter('nope')).toThrow(ConfigError);
  });

  it('finds adapters by capability and hides planned ones by default', () => {
    const gbp = findAdapters({ currency: 'gbp', feature: 'payouts' }).map((m) => m.key);
    expect(gbp).toEqual(expect.arrayContaining(['nuvion', 'sokin', 'flutterwave']));
    expect(gbp).not.toContain('jeeves');
    expect(findAdapters({ rail: 'stablecoin' }).map((m) => m.key)).toEqual(expect.arrayContaining(['bridge', 'nuvion']));
  });

  it('accepts third-party adapters', () => {
    registerAdapter(
      { name: 'x', key: 'acme', version: '1.0.0', capabilities: { rails: [], currencies: [], countries: [], features: [] }, configSchema: { type: 'object', required: [], properties: {} } },
      () => new JeevesAdapter(),
    );
    expect(listAdapters().some((m) => m.key === 'acme')).toBe(true);
  });

  it('Jeeves explains that there is no public API', async () => {
    await expect(new JeevesAdapter().createPayout()).rejects.toThrow(NotSupportedError);
    await expect(new JeevesAdapter().createPayout()).rejects.toThrow(/no.*developer API|does not publish/);
  });
});

describe('money helpers', () => {
  it('converts minor units without float drift', () => {
    expect(minorToDecimalString(1, 'USD')).toBe('0.01');
    expect(minorToDecimalString(123456, 'GBP')).toBe('1234.56');
    expect(minorToDecimalString(500, 'JPY')).toBe('500');
    expect(minorToDecimalString(1500, 'KWD')).toBe('1.500');
    expect(() => minorToDecimalString(1.5, 'USD')).toThrow(RangeError);
    expect(decimalToMinor('25.1', 'USD')).toBe(2510);
    expect(decimalToMinor('0.29', 'USD')).toBe(29);
  });
});
