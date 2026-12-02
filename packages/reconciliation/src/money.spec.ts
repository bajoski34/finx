import { toMinorUnits } from './money';
import { parseCsv, rowsFromCsv } from './csv';

describe('toMinorUnits', () => {
  it.each([
    ['1500.50', 'NGN', 150050n],
    ['1,500.5', 'NGN', 150050n],
    ['  20 ', 'USD', 2000n],
    ['-0.05', 'GBP', -5n],
    ['1500', 'JPY', 1500n],
    ['1.250', 'KWD', 1250n],
    ['3.10', 'NGN', 310n],
    ['0.10000', 'NGN', 10n],
    [12.34, 'NGN', 1234n],
  ])('%s %s is %s', (v, c, out) => {
    expect(toMinorUnits(v as string, c as string)).toBe(out);
  });

  it('stays fast and bounded on hostile input', () => {
    expect(() => toMinorUnits('1.' + '0'.repeat(100_000) + 'x', 'NGN')).toThrow(/64/);
    expect(toMinorUnits('1.' + '0'.repeat(50), 'NGN')).toBe(100n);
  });

  it.each([['1.234', 'NGN'], ['1.5', 'JPY'], ['1e5', 'NGN'], ['abc', 'NGN'], ['', 'NGN'], ['1.2.3', 'NGN'], ['$5', 'USD']])('refuses %s %s', (v, c) => {
    expect(() => toMinorUnits(v, c)).toThrow();
  });
});

describe('parseCsv', () => {
  it('handles quotes, commas, newlines in fields, CRLF and a BOM', () => {
    const text = '﻿reference,amount,note\r\npo-1,"1,500.50","said ""hi""\nthen left"\r\npo-2,20,\r\n';
    expect(parseCsv(text)).toEqual([
      { reference: 'po-1', amount: '1,500.50', note: 'said "hi"\nthen left' },
      { reference: 'po-2', amount: '20', note: '' },
    ]);
  });

  it('supports other delimiters and refuses malformed files', () => {
    expect(parseCsv('a;b\n1;2')).toEqual([{ 'a;b': '1;2' }]);
    expect(parseCsv('a;b\n1;2', { delimiter: ';' })).toEqual([{ a: '1', b: '2' }]);
    expect(() => parseCsv('a,b\n1')).toThrow(/row 2/);
    expect(() => parseCsv('a\n"open')).toThrow(/unterminated/);
    expect(() => parseCsv('a\n1\n2\n3', { maxRows: 2 })).toThrow(/rows/);
    expect(parseCsv('')).toEqual([]);
  });

  it('does not let a header pollute object prototypes', () => {
    const [row] = parseCsv('__proto__,x\nevil,1');
    expect(({} as any).evil).toBeUndefined();
    expect(row['x']).toBe('1');
  });

  it('maps rows and names the failing row', () => {
    const csv = 'ref,amt,cur,state\npo-1,10.00,NGN,SUCCESSFUL\npo-2,1.234,NGN,FAILED';
    const map = (r: Record<string, string>) => ({ reference: r['ref'], amount: toMinorUnits(r['amt'], r['cur']), currency: r['cur'], status: r['state'] === 'SUCCESSFUL' ? 'completed' : 'failed' });
    expect(() => rowsFromCsv(csv, map)).toThrow(/^row 3:/);
    expect(rowsFromCsv(csv.split('\n').slice(0, 2).join('\n'), map)).toEqual([{ reference: 'po-1', amount: 1000n, currency: 'NGN', status: 'completed' }]);
  });
});
