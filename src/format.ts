import { ClientProgress } from './client';
import { filledCells, PLAIN_THEME, Theme } from './theme';

const UNITS = ['B', 'KiB', 'MiB', 'GiB', 'TiB'];

/** Formats a byte count with binary units, e.g. `12.3 MiB`. */
export function formatBytes(bytes: number): string {
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < UNITS.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return unit === 0 ? `${value} B` : `${value.toFixed(1)} ${UNITS[unit]}`;
}

/**
 * A byte count for people, in the units Finder and disk makers use: `1.1 GB`.
 * `formatBytes` is for technical details, such as piece sizes, and for
 * progress lines that scripts may read.
 */
export function formatSize(bytes: number): string {
  let value = bytes;
  let unit = 0;
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  // 999.95 KB would be shown as 1000.0 KB.
  while (value >= (unit === 0 ? 1000 : 999.95) && unit < units.length - 1) {
    value /= 1000;
    unit += 1;
  }
  return `${unit === 0 ? value : value.toFixed(1)} ${units[unit]}`;
}

/** `1.1 MB/s`. */
export function formatRate(bytesPerSecond: number): string {
  return `${formatSize(Math.round(bytesPerSecond))}/s`;
}

/** Formats milliseconds as `m:ss` or `h:mm:ss`. */
export function formatDuration(ms: number): string {
  const total = Math.max(0, Math.round(ms / 1000));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = String(total % 60).padStart(2, '0');
  return h > 0 ? `${h}:${String(m).padStart(2, '0')}:${s}` : `${m}:${s}`;
}

export function formatSpeed(bytesPerSecond: number): string {
  return `${formatBytes(Math.round(bytesPerSecond))}/s`;
}

/** `45.2%`, rounded down so that it says 100% only when it's all there. */
export function percentText(f: number): string {
  return f >= 1 ? '100%' : `${(Math.floor(f * 1000) / 10).toFixed(1)}%`;
}

/** `45%`, for a glance: rounded down, as `percentText`. */
export function wholePercent(f: number): string {
  return `${f >= 1 ? 100 : Math.min(99, Math.floor(f * 100))}%`;
}

const BAR_WIDTH = 20;

/**
 * One progress line. Without color (and so possibly without Unicode), e.g. `[#####...] 45.2%  12.3 MiB / 27.2 MiB  1.2 MiB/s  ETA 0:12  6 peers`.
 */
export function formatProgressLine(progress: ClientProgress, bytesPerSecond: number, theme: Theme = PLAIN_THEME): string {
  const peerCount = `${progress.activePeers} peer${progress.activePeers === 1 ? '' : 's'}`;
  const uploaded = theme.upload(`uploaded ${formatBytes(progress.uploadedBytes)}`);
  if (progress.seeding) {
    return `${theme.good('Seeding:')} ${uploaded}  ${formatSpeed(bytesPerSecond)}  ${peerCount}`;
  }
  const fraction = progress.totalBytes === 0 ? 1 : progress.downloadedBytes / progress.totalBytes;
  const filled = filledCells(fraction, BAR_WIDTH);
  const bar =
    !theme.color
      ? `[${'#'.repeat(filled)}${'.'.repeat(BAR_WIDTH - filled)}]`
      : theme.bar(fraction, BAR_WIDTH, fraction === 1 ? 'good' : 'download');
  const remaining = progress.totalBytes - progress.downloadedBytes;
  const eta = bytesPerSecond > 0 ? formatDuration((remaining / bytesPerSecond) * 1000) : '--:--';
  const peers =
    progress.activePeers === 0 && progress.nextAnnounceInMs !== undefined
      ? theme.warning(`waiting for peers (next announce in ${formatDuration(progress.nextAnnounceInMs)})`)
      : peerCount;
  return (
    `${bar} ${theme.heading(fraction >= 1 ? '100.0%' : percentText(fraction).padStart(6))}  ` +
    `${formatBytes(progress.downloadedBytes)} / ${formatBytes(progress.totalBytes)}  ` +
    `${theme.download(formatSpeed(bytesPerSecond))}  ${theme.label('ETA')} ${eta}  ${peers}` +
    (progress.uploadedBytes > 0 ? `  ${uploaded}` : '')
  );
}
