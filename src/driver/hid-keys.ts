/** Keyboard-page (0x07) HID usages of named keys. */
const NAMED_KEYS: Record<string, number> = {
  enter: 40,
  return: 40,
  escape: 41,
  esc: 41,
  backspace: 42,
  tab: 43,
  space: 44,
  delete: 76,
  arrowright: 79,
  right: 79,
  arrowleft: 80,
  left: 80,
  arrowdown: 81,
  down: 81,
  arrowup: 82,
  up: 82,
};

/** A key name (Enter, Backspace, ArrowUp, ...) or a HID usage number as text, as its keyboard-page usage. */
export function resolveHidKey(key: string): number {
  const trimmed = key.trim();
  if (/^\d+$/.test(trimmed)) {
    const code = Number(trimmed);
    if (code >= 0 && code <= 255) return code;
  }
  const mapped = NAMED_KEYS[trimmed.toLowerCase()];
  if (mapped !== undefined) return mapped;
  throw new Error(
    `Unsupported key "${key}". Supported names: Enter, Return, Backspace, Tab, Escape, Space, Delete, ArrowUp/Down/Left/Right, or an integer HID usage code (0-255).`,
  );
}

export const LEFT_SHIFT = 225;

/** One key press: a keyboard-page usage, with Left Shift held around it when `shift` is set. */
export interface KeyStroke {
  usage: number;
  shift: boolean;
}

// Characters of the US keyboard layout, the simulator's default: [unshifted, shifted] per key.
const US_LAYOUT: Array<[number, string, string]> = [
  [30, '1', '!'], [31, '2', '@'], [32, '3', '#'], [33, '4', '$'], [34, '5', '%'],
  [35, '6', '^'], [36, '7', '&'], [37, '8', '*'], [38, '9', '('], [39, '0', ')'],
  [40, '\n', ''], [43, '\t', ''], [44, ' ', ''],
  [45, '-', '_'], [46, '=', '+'], [47, '[', '{'], [48, ']', '}'], [49, '\\', '|'],
  [51, ';', ':'], [52, "'", '"'], [53, '`', '~'], [54, ',', '<'], [55, '.', '>'], [56, '/', '?'],
];

const CHAR_TO_STROKE = new Map<string, KeyStroke>();
for (let i = 0; i < 26; i++) {
  CHAR_TO_STROKE.set(String.fromCharCode(97 + i), { usage: 4 + i, shift: false });
  CHAR_TO_STROKE.set(String.fromCharCode(65 + i), { usage: 4 + i, shift: true });
}
for (const [usage, plain, shifted] of US_LAYOUT) {
  CHAR_TO_STROKE.set(plain, { usage, shift: false });
  if (shifted) CHAR_TO_STROKE.set(shifted, { usage, shift: true });
}

/** Splits text into pieces of at most maxBytes of UTF-8, never inside a character. */
export function splitUtf8(text: string, maxBytes: number): string[] {
  const pieces: string[] = [];
  let current = '';
  let size = 0;
  for (const char of text) {
    const charSize = Buffer.byteLength(char, 'utf8');
    if (size + charSize > maxBytes && current) {
      pieces.push(current);
      current = '';
      size = 0;
    }
    current += char;
    size += charSize;
  }
  if (current) pieces.push(current);
  return pieces;
}

/**
 * The key presses that type `text` on the US keyboard layout, or null when a character has no key there
 * (other scripts, emoji), in which case the text is inserted as Unicode text instead.
 */
export function textToKeyStrokes(text: string): KeyStroke[] | null {
  const strokes: KeyStroke[] = [];
  for (const char of text.replace(/\r\n?/g, '\n')) {
    const stroke = CHAR_TO_STROKE.get(char);
    if (!stroke) return null;
    strokes.push(stroke);
  }
  return strokes;
}
