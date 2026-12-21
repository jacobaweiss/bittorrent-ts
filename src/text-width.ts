/** Terminal text measuring that knows about color codes and wide characters. */

// eslint-disable-next-line no-control-regex
const ANSI = /\x1b\[[0-9;?]*[A-Za-z]/y;

/** Columns a code point takes in a terminal: 0, 1, or 2. */
export function charWidth(codePoint: number): number {
  if (
    (codePoint >= 0x300 && codePoint <= 0x36f) || // combining marks
    (codePoint >= 0x200b && codePoint <= 0x200f) ||
    (codePoint >= 0xfe00 && codePoint <= 0xfe0f) // variation selectors
  ) {
    return 0;
  }
  if (
    (codePoint >= 0x1100 && codePoint <= 0x115f) ||
    (codePoint >= 0x2e80 && codePoint <= 0xa4cf && codePoint !== 0x303f) ||
    (codePoint >= 0xac00 && codePoint <= 0xd7a3) ||
    (codePoint >= 0xf900 && codePoint <= 0xfaff) ||
    (codePoint >= 0xfe30 && codePoint <= 0xfe4f) ||
    (codePoint >= 0xff00 && codePoint <= 0xff60) ||
    (codePoint >= 0xffe0 && codePoint <= 0xffe6) ||
    (codePoint >= 0x1f300 && codePoint <= 0x1f64f) ||
    (codePoint >= 0x1f900 && codePoint <= 0x1f9ff) ||
    (codePoint >= 0x20000 && codePoint <= 0x3fffd)
  ) {
    return 2;
  }
  return 1;
}

/** How many columns `text` takes, not counting color codes. */
export function visibleWidth(text: string): number {
  let width = 0;
  for (let i = 0; i < text.length; ) {
    ANSI.lastIndex = i;
    if (ANSI.test(text)) {
      i = ANSI.lastIndex;
      continue;
    }
    const codePoint = text.codePointAt(i) as number;
    width += charWidth(codePoint);
    i += codePoint > 0xffff ? 2 : 1;
  }
  return width;
}

/**
 * Cuts `text` to at most `width` columns, ending with `…` if anything was
 * cut. Color codes are kept, and reset at the end of a cut line.
 */
export function truncate(text: string, width: number): string {
  if (visibleWidth(text) <= width) {
    return text;
  }
  if (width <= 0) {
    return '';
  }
  let out = '';
  let used = 0;
  let colored = false;
  for (let i = 0; i < text.length; ) {
    ANSI.lastIndex = i;
    if (ANSI.test(text)) {
      out += text.slice(i, ANSI.lastIndex);
      colored = true;
      i = ANSI.lastIndex;
      continue;
    }
    const codePoint = text.codePointAt(i) as number;
    const w = charWidth(codePoint);
    if (used + w > width - 1) {
      break;
    }
    out += String.fromCodePoint(codePoint);
    used += w;
    i += codePoint > 0xffff ? 2 : 1;
  }
  return `${out}…${colored ? '\x1b[0m' : ''}`;
}

/** Pads with spaces on the right to `width` columns, cutting if longer. */
export function padEnd(text: string, width: number): string {
  const cut = truncate(text, width);
  return cut + ' '.repeat(Math.max(0, width - visibleWidth(cut)));
}

/** Pads with spaces on the left to `width` columns. */
export function padStart(text: string, width: number): string {
  return ' '.repeat(Math.max(0, width - visibleWidth(text))) + text;
}

/** `text` without its color codes. */
export function stripColor(text: string): string {
  return text.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '');
}
