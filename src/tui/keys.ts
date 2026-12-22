/**
 * Keys from a terminal in raw mode. Named keys come as escape sequences, and
 * a burst of input (a paste, or keys typed faster than they're read) as one
 * chunk, so a chunk is split into keys here.
 *
 * A key is either one printable character (`'q'`, `'G'`, `'日'`) or the name
 * of a key that prints nothing (`'up'`, `'enter'`, `'ctrl-c'`). Names are
 * longer than one character, so they never clash with typed text. Pasted
 * text is one key too (see `pasted`), so that a newline in it isn't Enter.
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
  '\x01': 'ctrl-a',
  '\x03': 'ctrl-c',
  '\x05': 'ctrl-e',
  '\x0b': 'ctrl-k',
  '\x15': 'ctrl-u',
  '\x17': 'ctrl-w',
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

// Bracketed paste: the terminal wraps pasted text in these, once the screen asks for it.
const PASTE_START = '\x1b[200~';
const PASTE_END = '\x1b[201~';
const PASTE = 'paste:';

/** The text of a paste key, or undefined for any other key. */
export function pasted(key: Key): string | undefined {
  return key.startsWith(PASTE) ? key.slice(PASTE.length) : undefined;
}

/**
 * `parseKeys` for a stream of input: a paste comes as one key however many
 * chunks it arrives in (a pseudo-terminal passes about 1 KiB at a time).
 */
export class KeyReader {
  private paste: string | undefined;

  read(data: string): Key[] {
    const keys: Key[] = [];
    let rest = data;
    while (rest !== '') {
      if (this.paste !== undefined) {
        // Look again a little before the new data: the end marker may have been split.
        const from = Math.max(0, this.paste.length - PASTE_END.length);
        const text = this.paste + rest;
        const end = text.indexOf(PASTE_END, from);
        if (end < 0) {
          this.paste = text;
          break;
        }
        keys.push(PASTE + text.slice(0, end));
        this.paste = undefined;
        rest = text.slice(end + PASTE_END.length);
        continue;
      }
      const start = rest.indexOf(PASTE_START);
      keys.push(...parseKeys(start < 0 ? rest : rest.slice(0, start)));
      if (start < 0) break;
      this.paste = '';
      rest = rest.slice(start + PASTE_START.length);
    }
    return keys;
  }
}
