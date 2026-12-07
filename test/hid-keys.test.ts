import { describe, expect, it } from 'vitest';
import { resolveHidKey, splitUtf8, textToKeyStrokes } from '../src/driver/hid-keys.js';

describe('textToKeyStrokes', () => {
  it('maps letters, digits, symbols and line breaks on the US layout', () => {
    expect(textToKeyStrokes('aZ0?\r\n')).toEqual([
      { usage: 4, shift: false },
      { usage: 29, shift: true },
      { usage: 39, shift: false },
      { usage: 56, shift: true },
      { usage: 40, shift: false },
    ]);
  });

  it('gives null for characters that have no key on the US layout', () => {
    expect(textToKeyStrokes('café')).toBeNull();
    expect(textToKeyStrokes('🙂')).toBeNull();
  });
});

describe('resolveHidKey', () => {
  it('accepts key names and usage numbers', () => {
    expect(resolveHidKey('Return')).toBe(40);
    expect(resolveHidKey('arrowup')).toBe(82);
    expect(resolveHidKey('225')).toBe(225);
    expect(() => resolveHidKey('Hyper')).toThrow(/Unsupported key/);
  });
});

describe('splitUtf8', () => {
  it('keeps pieces within the byte limit without cutting a character', () => {
    const pieces = splitUtf8('ab你好🙂', 6);
    expect(pieces).toEqual(['ab你', '好', '🙂']);
    expect(pieces.join('')).toBe('ab你好🙂');
  });
});
