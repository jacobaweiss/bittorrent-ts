import * as fs from 'fs/promises';
import * as path from 'path';

/** What the dashboard remembers between opens, in `<home>/ui.json`. */
export interface UiState {
  /** The filter tab, by name. */
  filter?: string;
  sort?: string;
  reverse?: boolean;
  /** Info hash of the selected torrent. */
  selected?: string;
  /** The show view's tab, by name. */
  showTab?: string;
  /** Whether leaving has said how to stop what runs in the background: once is enough. */
  toldHowToStop?: boolean;
}

export function uiStatePath(home: string): string {
  return path.join(home, 'ui.json');
}

/** The remembered state; nothing if there's none, or it's damaged. Values are checked by whoever uses them. */
export async function loadUiState(home: string): Promise<UiState> {
  let raw: unknown;
  try {
    raw = JSON.parse(await fs.readFile(uiStatePath(home), 'utf8'));
  } catch {
    return {};
  }
  if (typeof raw !== 'object' || raw === null) return {};
  const { filter, sort, reverse, selected, showTab, toldHowToStop } = raw as Record<string, unknown>;
  return {
    ...(typeof filter === 'string' && { filter }),
    ...(typeof sort === 'string' && { sort }),
    ...(typeof reverse === 'boolean' && { reverse }),
    ...(typeof selected === 'string' && /^[0-9a-f]{40}$/.test(selected) && { selected }),
    ...(typeof showTab === 'string' && { showTab }),
    ...(toldHowToStop === true && { toldHowToStop }),
  };
}

/** Saves the state, replacing the file in one step. Failing to remember isn't worth an error. */
export async function saveUiState(home: string, state: UiState): Promise<void> {
  const file = uiStatePath(home);
  const temp = `${file}.tmp`;
  try {
    await fs.writeFile(temp, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
    await fs.rename(temp, file);
  } catch {
    await fs.rm(temp, { force: true }).catch(() => undefined);
  }
}
