import { TorrentSummary } from '../summary';
import { isRunning } from '../torrent-rows';

/** How far back the speed sparklines go, in samples of one second. */
export const HISTORY_SECONDS = 120;

export interface SpeedSamples {
  down: readonly number[];
  up: readonly number[];
}

const NONE: SpeedSamples = { down: [], up: [] };

/**
 * The last two minutes of every torrent's speeds, for the show view's
 * sparklines. The dashboard samples the summaries it already has once a
 * second, so a torrent has a history from the moment the dashboard opened,
 * not just from when its show view did.
 */
export class SpeedHistory {
  private readonly samples = new Map<string, { down: number[]; up: number[] }>();

  /** Adds one sample for each torrent, and forgets torrents that are gone. */
  record(torrents: readonly TorrentSummary[]): void {
    const seen = new Set<string>();
    for (const t of torrents) {
      seen.add(t.infoHash);
      let s = this.samples.get(t.infoHash);
      if (!s) {
        s = { down: [], up: [] };
        this.samples.set(t.infoHash, s);
      }
      const running = isRunning(t);
      s.down.push(running && t.state !== 'seeding' ? t.downloadSpeed : 0);
      s.up.push(running ? t.uploadSpeed : 0);
      if (s.down.length > HISTORY_SECONDS) {
        s.down.shift();
        s.up.shift();
      }
    }
    for (const hash of this.samples.keys()) {
      if (!seen.has(hash)) this.samples.delete(hash);
    }
  }

  of(infoHash: string): SpeedSamples {
    return this.samples.get(infoHash) ?? NONE;
  }
}

const BLOCKS = [...'▁▂▃▄▅▆▇█'];
const ASCII = [...'_.-='];

/**
 * `values` as a line of `width` characters at most, scaled to the highest
 * value. More values than characters are averaged in groups. Anything above
 * zero gets at least the second-lowest character, so a trickle still shows.
 */
export function sparkline(values: readonly number[], width: number, ascii: boolean): string {
  const glyphs = ascii ? ASCII : BLOCKS;
  const points = squeeze(values, Math.max(0, width));
  const max = Math.max(0, ...points);
  const top = glyphs.length - 1;
  return points
    .map((v) => glyphs[v <= 0 || max <= 0 ? 0 : Math.max(1, Math.round((v / max) * top))] as string)
    .join('');
}

/** Averages `values` down to at most `width` points. */
function squeeze(values: readonly number[], width: number): number[] {
  if (values.length <= width) return [...values];
  const per = values.length / width;
  return Array.from({ length: width }, (_, i) => {
    const group = values.slice(Math.floor(i * per), Math.floor((i + 1) * per));
    return group.reduce((sum, v) => sum + v, 0) / Math.max(1, group.length);
  });
}
