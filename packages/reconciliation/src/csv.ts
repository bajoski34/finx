/**
 * Parses CSV (RFC 4180: quoted fields, doubled quotes, newlines inside quotes, CRLF, a leading BOM)
 * into one object per row, keyed by the header row. Header names are trimmed.
 */
export function parseCsv(text: string, options: { delimiter?: string; maxRows?: number } = {}): Record<string, string>[] {
  const d = options.delimiter ?? ',';
  if (d.length !== 1 || d === '"' || d === '\n' || d === '\r') throw new Error('delimiter must be one character other than a quote or newline');
  const max = options.maxRows ?? 1_000_000;
  const src = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let quoted = false;
  let i = 0;
  const endField = () => {
    row.push(field);
    field = '';
  };
  const endRow = () => {
    endField();
    if (!(row.length === 1 && row[0] === '')) rows.push(row);
    if (rows.length > max + 1) throw new Error(`more than ${max} rows`);
    row = [];
  };
  while (i < src.length) {
    const c = src[i];
    if (quoted) {
      if (c === '"' && src[i + 1] === '"') {
        field += '"';
        i += 2;
        continue;
      }
      if (c === '"') quoted = false;
      else field += c;
      i++;
      continue;
    }
    if (c === '"' && field === '') quoted = true;
    else if (c === d) endField();
    else if (c === '\n') endRow();
    else if (c === '\r') {
      if (src[i + 1] !== '\n') endRow();
    } else field += c;
    i++;
  }
  if (quoted) throw new Error('unterminated quoted field');
  if (field !== '' || row.length) endRow();

  const [header, ...body] = rows;
  if (!header) return [];
  const keys = header.map((h) => h.trim());
  return body.map((r, n) => {
    if (r.length !== keys.length) throw new Error(`row ${n + 2} has ${r.length} fields, the header has ${keys.length}`);
    const o: Record<string, string> = Object.create(null);
    keys.forEach((k, j) => (o[k] = r[j]));
    return o;
  });
}

/** Parse a CSV report and map each record to a SettlementRow. Errors name the row number. */
export function rowsFromCsv<T>(text: string, map: (record: Record<string, string>) => T, options?: { delimiter?: string }): T[] {
  return parseCsv(text, options).map((r, i) => {
    try {
      return map(r);
    } catch (e) {
      throw new Error(`row ${i + 2}: ${(e as Error).message}`);
    }
  });
}
