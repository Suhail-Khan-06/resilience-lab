import { describe, expect, it } from 'vitest';
import { fmtMetric, int, ms, pct, sec } from './format';
import { phaseBands } from '../components/charts';

describe('format helpers', () => {
  it('formats null as n/a and never NaN', () => {
    expect(pct(null)).toBe('n/a');
    expect(ms(undefined)).toBe('n/a');
    expect(sec(null)).toBe('n/a');
    expect(int(null)).toBe('n/a');
    expect(fmtMetric('%', null)).toBe('n/a');
  });
  it('formats values with sensible units', () => {
    expect(pct(0.623, 1)).toBe('62.3%');
    expect(ms(1500)).toBe('1.50 s');
    expect(ms(23.4)).toBe('23 ms');
    expect(ms(4.26)).toBe('4.3 ms');
    expect(sec(1.25)).toBe('1.3 s');
    expect(fmtMetric('x', 1.4321)).toBe('1.43x');
    expect(fmtMetric('req/s', 24.64)).toBe('24.6 /s');
  });
});

describe('phaseBands', () => {
  it('merges contiguous points of the same phase into bands', () => {
    const pts = [
      { t: 0, phase: 'baseline' as const }, { t: 0.5, phase: 'baseline' as const },
      { t: 1, phase: 'fault' as const }, { t: 1.5, phase: 'fault' as const }, { t: 2, phase: 'fault' as const },
      { t: 2.5, phase: 'recovery' as const },
    ];
    expect(phaseBands(pts)).toEqual([
      { x1: 0, x2: 1, phase: 'baseline' },
      { x1: 1, x2: 2.5, phase: 'fault' },
      { x1: 2.5, x2: 3, phase: 'recovery' },
    ]);
  });
});
