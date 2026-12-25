import { errorMessage, failureCode } from './errors';
import { printable, Theme } from './theme';
import type { TorrentSummary } from './summary';

/**
 * What the screens say about a torrent, in words that need no knowledge of
 * how torrents work (Story 50). Exact terms (peers, seeding, ratio, metadata)
 * are for the technical tabs, `-v`, the log, `--json` and piped output.
 */

export type StateOf = Pick<TorrentSummary, 'state' | 'checkPercent' | 'peers' | 'retryAt'> & Partial<Pick<TorrentSummary, 'missingFiles' | 'queue'>>;

/** `1st`, `2nd`, `3rd`, `11th`. */
export function ordinal(n: number): string {
  const tens = n % 100;
  const suffix = tens >= 11 && tens <= 13 ? 'th' : (['th', 'st', 'nd', 'rd'][n % 10] ?? 'th');
  return `${n}${suffix}`;
}

/** `next in line`, `2nd in line`. */
export function placeInLine(position: number): string {
  return position === 1 ? 'next in line' : `${ordinal(position)} in line`;
}

const count = (n: number, one: string, many = `${one}s`): string => `${n} ${n === 1 ? one : many}`;

/** Connected peers, as people: `1 person`, `12 people`. */
export function people(n: number): string {
  return count(n, 'person', 'people');
}

/** A rough time, as people say it: `under a minute`, `3 minutes`, `2 hours`, `5 days`. */
export function roughTime(seconds: number): string {
  if (seconds < 60) return 'under a minute';
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return count(minutes, 'minute');
  const hours = Math.round(seconds / 3600);
  if (hours < 48) return count(hours, 'hour');
  const days = Math.round(seconds / 86_400);
  return days <= 30 ? count(days, 'day') : 'over a month';
}

/** `about 3 minutes left`. */
export function timeLeft(seconds: number): string {
  const time = roughTime(seconds);
  return `${/^\d/.test(time) ? 'about ' : ''}${time} left`;
}

/** `in 1 minute`: until `iso`, in whole minutes, rounded up so that it never says 0. */
function untilTime(iso: string, now: number): string {
  return `in ${count(Math.max(1, Math.ceil((Date.parse(iso) - now) / 60_000)), 'minute')}`;
}

/** What a torrent is doing, in a few words. */
export function stateWords(t: StateOf, now = Date.now()): string {
  switch (t.state) {
    case 'starting':
      return 'Starting';
    case 'metadata':
      return 'Getting details';
    case 'checking':
      return `Checking files, ${t.checkPercent ?? 0}%`;
    case 'downloading':
      return t.peers === 0 ? 'Looking for people to download from' : 'Downloading';
    case 'seeding':
      return `Finished · sharing with ${t.peers ? people(t.peers) : 'others'}`;
    case 'queued':
      if (t.queue?.kind === 'seed') return 'Finished · waiting to share with others';
      return t.queue ? `Waiting its turn, ${placeInLine(t.queue.position)}` : 'Waiting its turn';
    case 'done':
      return 'Finished';
    case 'paused':
      return 'Paused';
    case 'failed':
      if (t.missingFiles) return 'Files missing';
      return t.retryAt !== undefined ? `Trying again ${untilTime(t.retryAt, now)}` : 'Failed';
    case 'stopped':
      return 'Stopped';
  }
}

/** The same in at most 13 columns, for tables. */
export function shortStateWords(t: StateOf): string {
  switch (t.state) {
    case 'metadata':
      return 'Getting info';
    case 'checking':
      return `Checking ${t.checkPercent ?? 0}%`;
    case 'downloading':
      return t.peers === 0 ? 'Searching' : 'Downloading';
    case 'seeding':
      return 'Sharing';
    case 'queued':
      return t.queue && t.queue.position < 1000 ? `Waiting ${ordinal(t.queue.position)}` : 'Waiting';
    case 'failed':
      return t.missingFiles ? 'Files missing' : t.retryAt !== undefined ? 'Trying again' : 'Failed';
    default:
      return stateWords(t);
  }
}

/** Whether it has stopped until the user does something. A failed torrent that's tried again by itself hasn't. */
export function needsAttention(t: Pick<TorrentSummary, 'state' | 'retryAt'>): boolean {
  return t.state === 'failed' && t.retryAt === undefined;
}

/** One word for the state, for counting: `2 downloading · 1 finished`. */
function countWord(t: Pick<TorrentSummary, 'state' | 'retryAt'>): string {
  switch (t.state) {
    case 'starting':
    case 'metadata':
    case 'checking':
      return 'starting';
    case 'seeding':
      return 'sharing';
    case 'queued':
      return 'waiting';
    case 'done':
      return 'finished';
    case 'failed':
      return needsAttention(t) ? 'attention' : 'waiting';
    default:
      return t.state;
  }
}

/** `2 downloading · 1 finished`: how many torrents are in each state. */
export function stateCounts(rows: readonly Pick<TorrentSummary, 'state' | 'retryAt'>[]): string {
  const counts = new Map<string, number>();
  for (const row of rows) counts.set(countWord(row), (counts.get(countWord(row)) ?? 0) + 1);
  return [...counts].map(([word, n]) => (word === 'attention' ? `${n} ${n === 1 ? 'needs' : 'need'} attention` : `${n} ${word}`)).join(' · ');
}

/** A problem in words: what happened, and what to do about it, if there's anything to do. */
export interface Problem {
  what: string;
  /** The same in at most 35 columns, for one-line rows. */
  short: string;
  todo?: string;
}

/** What `problemWords` needs to know about a torrent that failed. */
export type FailureOf = Partial<Pick<TorrentSummary, 'error' | 'errorCode' | 'missingFiles' | 'retryAt'>>;

/**
 * Explains a failure (Story 55). `again` is how to try again from where it's
 * shown, such as `press p`; leave it out for something that isn't in the list
 * yet. The error's own message is for the details, and shown here only when
 * there's nothing better.
 */
export function problemWords(t: FailureOf, again?: string): Problem {
  const thenAgain = again === undefined ? '.' : `, then ${again}${again.endsWith('again') ? '' : ' to try again'}.`;
  switch (t.missingFiles ? 'files-missing' : t.errorCode) {
    case 'disk-full':
      return { what: 'Your disk is full.', short: 'Your disk is full', todo: `Free up some space${thenAgain}` };
    case 'no-permission':
      return { what: 'Its files could not be saved in the chosen folder.', short: "Can't save in its folder", todo: `Check its disk is connected and lets you save${thenAgain}` };
    case 'folder-missing':
      return { what: 'The folder it was being saved in is gone.', short: 'Its folder is gone', todo: `Put it back, or reconnect its disk${thenAgain}` };
    case 'files-missing':
      return { what: 'The downloaded files are gone.', short: 'Its files are gone', ...(again !== undefined && { todo: `To download them again, ${again}.` }) };
    case 'nobody-found':
      return {
        what: 'Nobody is sharing this right now.', short: 'Nobody is sharing it right now',
        todo: t.retryAt !== undefined ? 'Nothing to do: it tries again by itself.' : `Check your internet connection${thenAgain}`,
      };
    case 'name-taken':
      return { what: 'Something with the same name is already in its folder.', short: 'Its name is taken in its folder', todo: `Move or rename that${thenAgain}` };
    case 'same-place':
      return { what: 'Another download is saved in the same place.', short: 'Same place as another download', todo: again === undefined ? 'Choose another folder.' : 'Remove this one, and add it again with another folder.' };
    case 'bad-torrent':
      return { what: "This torrent is damaged, or of a kind this app can't use.", short: 'Damaged, or not supported', todo: 'Try to get it from somewhere else.' };
    case 'torrent-file':
      return { what: "The .torrent file can't be opened.", short: "Its .torrent file can't be opened", todo: 'Check its name and folder.' };
    case 'bad-link':
      return { what: "That magnet link isn't complete.", short: "Its link isn't complete", todo: 'Copy the whole link again.' };
    default: {
      const what = t.error ? `Something went wrong: ${t.error.split('\n')[0]}` : 'Something went wrong.';
      return { what, short: what };
    }
  }
}

/** A problem as one piece of text. */
export function problemText({ what, todo }: Pick<Problem, 'what' | 'todo'>): string {
  return todo === undefined ? what : `${what} ${todo}`;
}

/** A failed torrent's problem, for a list of labels and values: with the original message, if it says more. */
export function problemRows(t: FailureOf, again: string): Array<[label: string, text: string]> {
  const { what, todo } = problemWords(t, again);
  return [
    ['Problem', what],
    ...(todo !== undefined ? [['What to do', todo] as [string, string]] : []),
    ...(t.error !== undefined && !what.endsWith(t.error) ? [['Details', t.error] as [string, string]] : []),
  ];
}

/** An error in words, if its kind is known; otherwise its own message, which is then for the user. */
export function errorWords(err: unknown, again?: string): { text: string; details?: string } {
  const errorCode = failureCode(err);
  const message = errorMessage(err);
  return errorCode === undefined ? { text: message } : { text: problemText(problemWords({ errorCode }, again)), details: message };
}

/** An error for the shell: `Error:`, the words, and the original message below them. */
export function errorLines(err: unknown, errTheme: Theme, again?: string): string {
  const { text, details } = errorWords(err, again);
  return `${errTheme.error('Error:')} ${printable(text)}${details === undefined ? '' : `\n${errTheme.dim(`  Details: ${printable(details)}`)}`}`;
}
