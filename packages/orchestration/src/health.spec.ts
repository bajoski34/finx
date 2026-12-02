import { HealthTracker } from './health';

describe('HealthTracker', () => {
  let clock = 0;
  const make = () => new HealthTracker({ minSamples: 4, failureRateToOpen: 0.5, cooldownMs: 1000, now: () => clock });

  it('starts neutral and smooths small samples', () => {
    const h = make();
    expect(h.get('a', 'NGN')).toEqual({ successRate: 0.5, samples: 0, circuit: 'closed' });
    h.record('a', 'NGN', true);
    expect(h.get('a', 'NGN').successRate).toBeCloseTo(2 / 3);
  });

  it('opens per corridor, probes once after the cooldown, then closes or reopens', () => {
    const h = make();
    for (let i = 0; i < 4; i++) h.record('a', 'KES', false);
    expect(h.get('a', 'KES').circuit).toBe('open');
    expect(h.get('a', 'NGN').circuit).toBe('closed');
    expect(h.allow('a', 'KES')).toBe(false);

    clock += 1000;
    expect(h.allow('a', 'KES')).toBe(true); // the probe
    expect(h.allow('a', 'KES')).toBe(false); // only one
    h.record('a', 'KES', false);
    expect(h.get('a', 'KES').circuit).toBe('open');

    clock += 1000;
    expect(h.allow('a', 'KES')).toBe(true);
    h.record('a', 'KES', true);
    expect(h.get('a', 'KES').circuit).toBe('closed');
    expect(h.allow('a', 'KES')).toBe(true);
  });

  it('does not open before minSamples', () => {
    const h = make();
    for (let i = 0; i < 3; i++) h.record('a', 'NGN', false);
    expect(h.get('a', 'NGN').circuit).toBe('closed');
  });

  it('turns an accepted payout that later failed into one failure, not two samples', () => {
    const h = make();
    for (let i = 0; i < 4; i++) h.record('a', 'NGN', true);
    for (let i = 0; i < 4; i++) h.amendToFailure('a', 'NGN');
    expect(h.get('a', 'NGN')).toMatchObject({ samples: 4, circuit: 'open' });
  });
});
