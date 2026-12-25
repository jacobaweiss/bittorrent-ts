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

/** One word for the state, for counting: `2 downloading · 1 finished`. */
function countWord(state: TorrentSummary['state']): string {
  switch (state) {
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
    default:
      return state;
  }
}

/** `2 downloading · 1 finished`: how many torrents are in each state. */
export function stateCounts(rows: readonly Pick<TorrentSummary, 'state'>[]): string {
  const counts = new Map<string, number>();
  for (const { state } of rows) counts.set(countWord(state), (counts.get(countWord(state)) ?? 0) + 1);
  return [...counts].map(([word, n]) => `${n} ${word}`).join(' · ');
}
