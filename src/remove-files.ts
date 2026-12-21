import * as fs from 'fs/promises';
import * as path from 'path';
import { PART_MARKER, PART_SUFFIX } from './piece-writer';
import { TorrentMetadata } from './torrent';

export interface TorrentFiles {
  /** Regular files this torrent wrote, that exist now. */
  files: string[];
  /** Their total size. */
  bytes: number;
  /** Directories that may be left empty, deepest first. */
  directories: string[];
}

const lstat = (p: string) => fs.lstat(p).catch(() => undefined);

/** Whether `child` is `parent` or inside it. */
function isInside(parent: string, child: string): boolean {
  const relative = path.relative(parent, child);
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
}

/**
 * Finds what a torrent saved at `outputPath` has on disk: its finished files
 * and its partial download. Only regular files are listed, and never one
 * reached through a symlinked directory, so deleting them can't reach
 * anything else.
 */
export async function findTorrentFiles(outputPath: string, torrent: TorrentMetadata): Promise<TorrentFiles> {
  const found: TorrentFiles = { files: [], bytes: 0, directories: [] };
  const addFile = async (file: string, root: string): Promise<void> => {
    const stat = await lstat(file);
    if (!stat?.isFile()) return;
    const realRoot = await fs.realpath(root).catch(() => undefined);
    const realParent = await fs.realpath(path.dirname(file)).catch(() => undefined);
    if (realRoot === undefined || realParent === undefined || !isInside(realRoot, realParent)) return;
    found.files.push(file);
    found.bytes += stat.size;
  };
  if (!torrent.isMultiFile) {
    const dir = path.dirname(outputPath);
    for (const file of [outputPath, outputPath + PART_SUFFIX, outputPath + PART_SUFFIX + PART_MARKER]) {
      await addFile(file, dir);
    }
    return found;
  }
  const directories = new Set<string>();
  for (const root of [outputPath, outputPath + PART_SUFFIX]) {
    if (!(await lstat(root))?.isDirectory()) continue;
    for (const entry of torrent.files) {
      if (entry.padding) continue;
      const file = path.join(root, ...entry.path);
      await addFile(file, root);
      for (let dir = path.dirname(file); isInside(root, dir); dir = path.dirname(dir)) {
        directories.add(dir);
        if (dir === root) break;
      }
    }
    await addFile(path.join(root, PART_MARKER), root);
    directories.add(root);
  }
  found.directories = [...directories].sort((a, b) => b.length - a.length);
  return found;
}

/** Deletes what `findTorrentFiles` found, and the directories that are then empty. */
export async function deleteTorrentFiles(found: TorrentFiles): Promise<void> {
  for (const file of found.files) {
    await fs.rm(file, { force: true });
  }
  for (const dir of found.directories) {
    await fs.rmdir(dir).catch(() => undefined); // not empty: something else is in it
  }
}
