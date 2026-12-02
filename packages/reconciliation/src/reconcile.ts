import { Finding, FindingKind, LedgerLike, PayoutsLike, ReconcileResult, RouterLike, SettlementRow, Severity } from './types';

const SEVERITY: Record<FindingKind, Severity> = {
  matched: 'ok',
  in_flight: 'ok',
  ledger_behind: 'fixable',
  missing_in_ledger: 'critical',
  amount_mismatch: 'critical',
  paid_but_ledger_released: 'critical',
  unexpected_provider: 'critical',
  duplicate_in_report: 'critical',
  missing_at_provider: 'warning',
  ledger_ahead: 'warning',
};

export interface ReconcileOptions {
  /** The provider this report came from, as named in your routes and webhooks. */
  provider: string;
  rows: SettlementRow[];
  ledger: LedgerLike;
  /** Pass your PayoutRouter to catch payouts this provider made that were routed elsewhere. */
  router?: RouterLike;
  /** References you expect this provider to have reported for the period. */
  expected?: Iterable<string>;
  /** Ledger entry id for a payout reference. Default `payout:<reference>`, as PayoutLedger uses. */
  entryId?: (reference: string) => string;
}

/**
 * Compare a provider's settlement report with the ledger (and, if given, the router's history).
 * Read-only: it changes nothing. Use `applyFixes()` to act on the fixable findings.
 */
export async function reconcilePayouts(options: ReconcileOptions): Promise<ReconcileResult> {
  const provider = options.provider;
  const entryId = options.entryId ?? ((r: string) => `payout:${r}`);
  const findings: Finding[] = [];
  const totals: ReconcileResult['totals'] = {};
  const paidSeen = new Set<string>();
  const reported = new Set<string>();

  const add = (f: Omit<Finding, 'severity' | 'provider'>) => findings.push({ ...f, provider, severity: SEVERITY[f.kind] });

  for (const row of options.rows) {
    const reference = row.reference;
    const currency = row.currency.toUpperCase();
    const amount = BigInt(row.amount);
    reported.add(reference);

    const t = (totals[currency] ??= { paid: 0n, fees: 0n, rows: 0 });
    t.rows++;
    if (row.status === 'completed') t.paid += amount;
    if (row.fee !== undefined) t.fees += BigInt(row.fee);

    if (row.status === 'completed') {
      if (paidSeen.has(reference)) {
        add({ reference, kind: 'duplicate_in_report', row, detail: `${provider} reports ${reference} as paid more than once.` });
        continue;
      }
      paidSeen.add(reference);
    }

    // Did the router ever leave this payout with this provider?
    if (options.router && row.status === 'completed') {
      const record = await options.router.getRecord(reference);
      const mine = record?.attempts.find((a) => a.provider === provider);
      if (record && (!mine || mine.outcome === 'rejected' || mine.outcome === 'failed')) {
        const where = record.attempts.filter((a) => a !== mine).map((a) => `${a.provider} (${a.outcome})`).join(', ') || 'nowhere else';
        add({
          reference,
          kind: 'unexpected_provider',
          row,
          detail: `${provider} paid ${reference}, but the router has it as ${mine ? mine.outcome : 'never sent'} there; also sent to ${where}. Check for a double payout.`,
        });
        continue;
      }
    }

    const entry = await options.ledger.getEntry(entryId(reference));
    if (!entry) {
      if (row.status === 'completed') add({ reference, kind: 'missing_in_ledger', row, detail: `${provider} paid ${reference}, but the ledger has no such payout.` });
      continue;
    }
    const main = entry.legs.find((l) => l.code === 1) ?? entry.legs[0];
    const ledger = { status: entry.status, amount: main?.amount, currency: main?.currency };

    if (!main || main.currency.toUpperCase() !== currency || main.amount !== amount) {
      add({ reference, kind: 'amount_mismatch', row, ledger, detail: `${provider} reports ${amount} ${currency}; the ledger holds ${main?.amount} ${main?.currency}.` });
      continue;
    }

    const reversed = entry.status === 'committed' && (await options.ledger.getEntry(`${entryId(reference)}:reversal`)) !== undefined;
    const fix = (outcome: 'completed' | 'failed' | 'reversed') => ({ type: `events.payout.${outcome}` as const, provider, id: `recon:${provider}:${reference}:${outcome}`, data: { reference } });

    switch (row.status) {
      case 'completed':
        if (entry.status === 'committed' && !reversed) add({ reference, kind: 'matched', row, ledger, detail: 'Paid on both sides.' });
        else if (entry.status === 'pending') add({ reference, kind: 'ledger_behind', row, ledger, fix: fix('completed'), detail: `${provider} paid ${reference}; the ledger still holds it as reserved.` });
        else add({ reference, kind: 'paid_but_ledger_released', row, ledger, detail: `${provider} paid ${reference}, but the ledger ${reversed ? 'reversed' : entry.status} it: the money went out and was given back.` });
        break;
      case 'failed':
      case 'reversed':
        if (entry.status === 'released' || entry.status === 'expired' || reversed) add({ reference, kind: 'matched', row, ledger, detail: 'Not paid on both sides.' });
        else if (entry.status === 'pending' || entry.status === 'committed') add({ reference, kind: 'ledger_behind', row, ledger, fix: fix(row.status === 'reversed' ? 'reversed' : 'failed'), detail: `${provider} reports ${reference} as ${row.status}; the ledger still has it as ${entry.status}.` });
        else add({ reference, kind: 'amount_mismatch', row, ledger, detail: `Unexpected ledger state ${entry.status} for ${reference}.` });
        break;
      default:
        if (entry.status === 'pending') add({ reference, kind: 'in_flight', row, ledger, detail: 'In flight on both sides.' });
        else add({ reference, kind: 'ledger_ahead', row, ledger, detail: `${provider} still shows ${reference} in flight; the ledger has it as ${entry.status}.` });
    }
  }

  for (const reference of options.expected ?? []) {
    if (!reported.has(reference)) add({ reference, kind: 'missing_at_provider', detail: `${provider} did not report ${reference}.` });
  }

  const counts = Object.fromEntries(Object.keys(SEVERITY).map((k) => [k, 0])) as Record<FindingKind, number>;
  const bySeverity: Record<Severity, number> = { ok: 0, fixable: 0, warning: 0, critical: 0 };
  for (const f of findings) {
    counts[f.kind]++;
    bySeverity[f.severity]++;
  }
  return { provider, findings, counts, bySeverity, totals };
}

export interface ApplyFixesResult {
  applied: { reference: string; outcome: 'completed' | 'failed' | 'reversed' }[];
  /** Failed payouts that another provider could still take: call `router.payout()` instead. */
  reroutable: string[];
}

/**
 * Bring the ledger up to date for `ledger_behind` findings, and record the outcome in the router.
 * Touches nothing else: critical findings are for a person. When a provider failed a payout and
 * the router could send it elsewhere, the reservation is kept and the reference is returned in
 * `reroutable` instead of being released.
 */
export async function applyFixes(result: ReconcileResult, deps: { payouts: PayoutsLike; router?: RouterLike }): Promise<ApplyFixesResult> {
  const out: ApplyFixesResult = { applied: [], reroutable: [] };
  for (const f of result.findings) {
    if (f.kind !== 'ledger_behind' || !f.fix) continue;
    const outcome = f.fix.type === 'events.payout.completed' ? 'completed' : f.fix.type === 'events.payout.reversed' ? 'reversed' : 'failed';
    if (deps.router?.resolve) {
      const r = await deps.router.resolve(f.reference, f.provider, outcome, f.row?.currency);
      // Only reroute a payout that was still reserved: a committed one already left the wallet.
      if (outcome === 'failed' && r.canReroute && f.ledger?.status === 'pending') {
        out.reroutable.push(f.reference);
        continue;
      }
    }
    await deps.payouts.settle(f.fix);
    out.applied.push({ reference: f.reference, outcome });
  }
  return out;
}
