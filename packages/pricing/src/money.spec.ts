import { allocate, divRound, formatRatio, parseDecimal, RoundingMode } from './money';

describe('divRound', () => {
  const cases: Array<[bigint, bigint, RoundingMode, bigint]> = [
    [1n, 2n, 'half_up', 1n], [1n, 2n, 'half_even', 0n], [1n, 2n, 'up', 1n], [1n, 2n, 'down', 0n],
    [3n, 2n, 'half_up', 2n], [3n, 2n, 'half_even', 2n], [3n, 2n, 'down', 1n],
    [5n, 2n, 'half_even', 2n], [7n, 2n, 'half_even', 4n],
    [49_950n, 10_000n, 'half_up', 5n], [49_950n, 10_000n, 'down', 4n],
    [1n, 3n, 'half_up', 0n], [2n, 3n, 'half_up', 1n], [1n, 3n, 'up', 1n],
    [10n, 5n, 'up', 2n],
  ];
  it.each(cases)('%s / %s with %s = %s', (n, d, mode, expected) => {
    expect(divRound(n, d, mode)).toBe(expected);
  });
});

describe('allocate', () => {
  it('always adds up exactly and gives each part its fair share within one unit', () => {
    let seed = 42;
    const rand = (n: number) => (seed = (seed * 1103515245 + 12345) % 2 ** 31) % n;
    for (let run = 0; run < 2000; run++) {
      const total = BigInt(rand(1_000_000));
      const weights = Array.from({ length: 1 + rand(6) }, () => rand(100));
      if (!weights.some((w) => w > 0)) weights[0] = 1;
      const parts = allocate(total, weights);
      expect(parts.reduce((a, b) => a + b, 0n)).toBe(total);
      const sum = BigInt(weights.reduce((a, b) => a + b, 0));
      parts.forEach((p, i) => {
        const floor = (total * BigInt(weights[i])) / sum;
        expect(p === floor || p === floor + 1n).toBe(true);
      });
    }
  });

  it('gives leftover units to the largest remainders, ties in order', () => {
    expect(allocate(100n, [1, 1, 1])).toEqual([34n, 33n, 33n]);
    expect(allocate(5000n, [80, 20])).toEqual([4000n, 1000n]);
    expect(allocate(1n, [0, 1])).toEqual([0n, 1n]);
  });

  it('refuses unusable weights', () => {
    expect(() => allocate(10n, [])).toThrow();
    expect(() => allocate(10n, [0, 0])).toThrow();
    expect(() => allocate(10n, [-1])).toThrow();
    expect(() => allocate(10n, [1.5])).toThrow();
  });
});

describe('decimals', () => {
  it('parses plain decimals exactly and refuses anything else', () => {
    expect(parseDecimal('1520.45')).toEqual({ num: 152045n, den: 100n });
    expect(parseDecimal('0.00052')).toEqual({ num: 52n, den: 100000n });
    for (const bad of ['1e3', '-1', '', 'abc', '1.2.3', '0', '0.000']) expect(() => parseDecimal(bad)).toThrow();
  });

  it('formats fractions without float error', () => {
    expect(formatRatio({ num: 52n * 9850n, den: 100000n * 10000n }, 12)).toBe('0.0005122');
    expect(formatRatio({ num: 1n, den: 3n }, 4)).toBe('0.3333');
    expect(formatRatio({ num: 151n, den: 1n })).toBe('151');
  });
});
