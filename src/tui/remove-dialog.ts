import { errorMessage } from '../errors';
import { formatBytes } from '../format';
import { displayName, displayPath } from '../list-view';
import { TorrentSummary } from '../summary';
import { truncate } from '../text-width';
import { PLAIN_THEME, printable, Theme } from '../theme';
import { filesToDelete } from '../torrent-actions';
import { Dialog, DialogBody, focusMark, wrapText } from './dialog';
import { Key } from './keys';
import { truncatePath } from './show-tabs';

export interface RemoveDialogOptions {
  torrent: TorrentSummary;
  /** What deleting would delete, as `remove --delete-files` shows it. */
  files(): Promise<{ files: number; bytes: number; outputPath?: string }>;
  /** Removes it, deleting only its own files with `deleteFiles`, and says what happened. */
  remove(deleteFiles: boolean): Promise<string>;
  /** The dialog has closed: what to say in the status line. */
  done(message: string): void;
  update(): void;
}

const KEEP = 0;
const DELETE = 1;
const CANCEL = 2;

/**
 * `d` in the dashboard: remove the torrent and keep its files (the choice
 * already made), delete its files too, or cancel. Deleting asks once more,
 * for a typed `y`. Steps and messages are `remove`'s (`removeTorrent`).
 */
export class RemoveDialog implements Dialog {
  closed = false;
  private choice = KEEP;
  private confirming = false;
  /** What deleting would delete, once the daemon says. */
  private files: { files: number; bytes: number; outputPath?: string } | { error: string } | undefined;
  private error: string | undefined;
  private busy = false;

  constructor(private readonly options: RemoveDialogOptions) {
    options.files().then(
      (files) => {
        this.files = files;
        options.update();
      },
      (err: unknown) => {
        this.files = { error: printable(errorMessage(err)) };
        options.update();
      },
    );
  }

  handleKey(key: Key): void {
    if (key === 'escape' || key === 'ctrl-c') {
      this.closed = true;
      return;
    }
    if (this.busy) return;
    if (this.confirming) {
      this.confirming = false;
      if (key === 'y' || key === 'Y') void this.remove(true);
      return; // anything else: back to the choices
    }
    switch (key) {
      case 'up':
      case 'k':
        this.choice = Math.max(KEEP, this.choice - 1);
        break;
      case 'down':
      case 'j':
      case 'tab':
        this.choice = Math.min(CANCEL, this.choice + 1);
        break;
      case 'enter':
        if (this.choice === KEEP) void this.remove(false);
        else if (this.choice === DELETE) this.confirming = true;
        else this.closed = true;
        break;
      default:
        break;
    }
  }

  private async remove(deleteFiles: boolean): Promise<void> {
    this.busy = true;
    this.error = undefined;
    try {
      const message = await this.options.remove(deleteFiles);
      this.closed = true;
      this.options.done(message);
    } catch (err) {
      const text = printable(errorMessage(err));
      if (this.closed) this.options.done(text);
      else this.error = text;
    } finally {
      this.busy = false;
      this.options.update();
    }
  }

  render(width: number, _height: number, theme: Theme): DialogBody {
    const { torrent } = this.options;
    const name = theme.name(displayName(torrent));
    const files = this.files;
    let lines: string[];
    if (this.confirming) {
      // In full, the path too: it's what is about to go.
      const known = files !== undefined && !('error' in files) ? files : undefined;
      const what =
        known?.files === 0 ? 'Nothing was downloaded yet, so there is nothing to delete.' : `This deletes ${known ? filesToDelete(torrent, known, PLAIN_THEME) : 'its files'} from disk.`;
      lines = [
        `Delete the files of "${name}"?`,
        '',
        ...wrapText(what, width).map((line) => theme.warning(line)),
        'Only files this torrent downloaded are deleted.',
        '',
        `Type ${theme.heading('y')} to delete them, any other key to go back.`,
      ];
    } else {
      const choice = (i: number, text: string): string => focusMark(this.choice === i, theme) + text;
      let size: string;
      let where: string[] = [];
      if (files === undefined) size = theme.dim('…');
      else if ('error' in files) size = theme.dim(`size not known: ${files.error}`);
      else if (files.files === 0) size = theme.dim('nothing downloaded yet');
      else {
        size = formatBytes(files.bytes);
        where = [theme.dim(`    in ${truncatePath(displayPath(files.outputPath ?? torrent.outputDir), Math.max(1, width - 7))}`)];
      }
      lines = [
        `Remove "${name}"?`,
        '',
        choice(KEEP, 'Remove it, keep its files'),
        choice(DELETE, `Delete its files too: ${size}`),
        ...where,
        choice(CANCEL, 'Cancel'),
        '',
        ...(this.busy ? [theme.dim('Removing…')] : this.error !== undefined ? wrapText(this.error, width).map((line) => theme.error(line)) : ['']),
        '',
        theme.dim('↑↓ choose · enter ok · esc cancel'),
      ];
    }
    return { title: this.confirming ? 'Delete files' : 'Remove a torrent', lines: lines.map((line) => truncate(line, width)) };
  }
}
