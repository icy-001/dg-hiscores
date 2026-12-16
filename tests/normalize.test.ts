import { describe, expect, it } from 'vitest';
import {
  cleanDisplayName,
  formatExactFloorTime,
  formatFloorTime,
  formatImprovement,
  normalizeRsn,
  parseJagexKillTime,
  parseTimeToSeconds,
} from '../src/lib/normalize.js';

describe('RSN normalization and time formatting', () => {
  it('cleans nonbreaking spaces while preserving original casing', () => {
    expect(cleanDisplayName('Born\u00A0For\u00A0DG')).toBe('Born For DG');
    expect(cleanDisplayName('  Bib\u00A0Bab\u00A0Bob  ')).toBe('Bib Bab Bob');
    expect(cleanDisplayName('x\u00A0h\u00A0e\u00A0a\u00A0r\u00A0t\u00A0x')).toBe('x h e a r t x');
  });

  it('normalizes case, spaces, underscores, and nonbreaking spaces equivalently', () => {
    const variants = [
      'Born For DG',
      'Born\u00A0For\u00A0DG',
      'born_for_dg',
      'BORN__FOR   DG',
      '  Born_For\u00A0dg ',
    ];
    const normalized = new Set(variants.map(normalizeRsn));
    expect(normalized.size).toBe(1);
    expect(normalized.has('born for dg')).toBe(true);
  });

  it('preserves hyphens as distinct characters while still matching case-insensitively', () => {
    expect(normalizeRsn('Ice-Cold')).toBe('ice-cold');
    expect(normalizeRsn('Ice Cold')).not.toBe(normalizeRsn('Ice-Cold'));
  });

  it('parses HH:MM:SS and M:SS times strictly into integer seconds', () => {
    expect(parseTimeToSeconds('00:04:42')).toBe(282);
    expect(parseTimeToSeconds('00:11:16')).toBe(676);
    expect(parseTimeToSeconds('01:02:03')).toBe(3723);
    expect(parseTimeToSeconds('4:55')).toBe(295);
    expect(() => parseTimeToSeconds('00:65:00')).toThrow();
    expect(() => parseTimeToSeconds('not-a-time')).toThrow();
  });

  it('parses Jagex floating-point tick times cleanly without IEEE 754 drift', () => {
    expect(parseJagexKillTime(282.6)).toEqual({ timeSeconds: 282, exactTimeSeconds: 282.6 });
    expect(parseJagexKillTime(287.40002)).toEqual({ timeSeconds: 287, exactTimeSeconds: 287.4 });
    expect(parseJagexKillTime(676.80005)).toEqual({ timeSeconds: 676, exactTimeSeconds: 676.8 });
    expect(() => parseJagexKillTime(0)).toThrow();
    expect(() => parseJagexKillTime(Number.NaN)).toThrow();
  });

  it('formats times as M:SS under 1 hour and H:MM:SS at or above 1 hour', () => {
    expect(formatFloorTime(282)).toBe('4:42');
    expect(formatFloorTime(605)).toBe('10:05');
    expect(formatFloorTime(3599)).toBe('59:59');
    expect(formatFloorTime(3600)).toBe('1:00:00');
    expect(formatFloorTime(3665)).toBe('1:01:05');
    expect(formatFloorTime(null)).toBe('—');
    expect(formatExactFloorTime(282.6)).toBe('4:42.6');
    expect(formatImprovement(7)).toBe('-7s');
    expect(formatImprovement(65)).toBe('-1:05');
  });
});
