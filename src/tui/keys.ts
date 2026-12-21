/**
 * Keys from a terminal in raw mode. Named keys come as escape sequences, and
 * a burst of input (a paste, or keys typed faster than they're read) as one
 * chunk, so a chunk is split into keys here.
 *
 * A key is either one printable character (`'q'`, `'G'`, `'日'`) or the name
 * of a key that prints nothing (`'up'`, `'enter'`, `'ctrl-c'`). Names are
 * longer than one character, so they never clash with typed text.
 */
export type Key = string;

const SEQUENCES: Record<string, Key> = {
  '\x1b[A': 'up',
  '\x1b[B': 'down',
  '\x1b[C': 'right',
  '\x1b[D': 'left',
  '\x1bOA': 'up',
  '\x1bOB': 'down',
  '\x1bOC': 'right',
  '\x1bOD': 'left',
  '\x1b[5~': 'pageup',
  '\x1b[6~': 'pagedown',
  '\x1b[H': 'home',
  '\x1b[F': 'end',
  '\x1bOH': 'home',
  '\x1bOF': 'end',
  '\x1b[1~': 'home',
  '\x1b[4~': 'end',
  '\x1b[7~': 'home',
  '\x1b[8~': 'end',
  '\x1b[3~': 'delete',
  '\x1b[Z': 'shift-tab',
};

const CONTROLS: Record<string, Key> = {
  '\r': 'enter',
  '\n': 'enter',
  '\t': 'tab',
  '\x7f': 'backspace',
  '\b': 'backspace',
  '\x03': 'ctrl-c',
  '\x15': 'ctrl-u',
  '\x1b': 'escape',
};

// An escape sequence (CSI or SS3), or one character.
const TOKEN = /\x1b\[[0-9;?]*[ -/]*[@-~]|\x1bO[A-Za-z]|[\s\S]/gu;

/** Splits raw terminal input into keys. Sequences it doesn't know are dropped. */
export function parseKeys(data: string): Key[] {
  const keys: Key[] = [];
  for (const [token] of data.matchAll(TOKEN)) {
    const named = SEQUENCES[token] ?? CONTROLS[token];
    if (named !== undefined) {
      keys.push(named);
    } else if (!token.startsWith('\x1b') && !/^[\u0000-\u001f\u007f-\u009f]$/.test(token)) {
      keys.push(token);
    }
  }
  return keys;
}
