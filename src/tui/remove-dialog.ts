import { errorMessage } from '../errors';
import { formatSize } from '../format';
import { displayName, displayPath } from '../list-view';
import { TorrentSummary } from '../summary';
import { truncate } from '../text-width';
import { PLAIN_THEME, printable, Theme } from '../theme';
import { filesToDelete } from '../torrent-actions';
import { ChoiceList, Dialog, DialogBody, wrapText } from './dialog';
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
const CHOICES = 3; // and Cancel

/** When asked again whether to delete: the first choice goes back, so that Enter twice deletes nothing. */
const YES_DELETE = 1;

/**
 * `d` in the dashboard: remove the torrent and keep its files (the choice
 * already made), delete its files too, or cancel. Deleting asks once more.
 * Steps and messages are `remove`'s (`removeTorrent`).
 */
export class RemoveDialog implements Dialog {
  closed = false;
  private readonly choices = new ChoiceList(CHOICES, KEEP);
  /** The second question, while it's asked. */
  private confirming: ChoiceList | undefined;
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
      const chosen = key === 'y' || key === 'Y' ? YES_DELETE : key === 'n' || key === 'N' ? 0 : this.confirming.handleKey(key);
      if (chosen === undefined) return;
      this.confirming = undefined;
      if (chosen === YES_DELETE) void this.remove(true);
      return;
    }
    const chosen = this.choices.handleKey(key);
    if (chosen === KEEP) void this.remove(false);
    else if (chosen === DELETE) this.confirming = new ChoiceList(2);
    else if (chosen !== undefined) this.closed = true;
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
        ...this.confirming.render(['No, keep them', 'Yes, delete them'], theme),
        '',
        theme.dim('↑↓ choose · enter ok · esc cancel'),
      ];
    } else {
      let size: string;
      let where: string[] = [];
      if (files === undefined) size = theme.dim('…');
      else if ('error' in files) size = theme.dim('size not known');
      else if (files.files === 0) size = theme.dim('nothing downloaded yet');
      else {
        size = formatSize(files.bytes);
        where = [theme.dim(`    in ${truncatePath(displayPath(files.outputPath ?? torrent.outputDir), Math.max(1, width - 7))}`)];
      }
      const [keep, del, cancel] = this.choices.render(['Remove from the list (keep the files)', `Delete the files too (${size})`, 'Cancel'], theme);
      lines = [
        `Remove "${name}"?`,
        '',
        keep as string,
        del as string,
        ...where,
        cancel as string,
        '',
        ...(this.busy ? [theme.dim('Removing…')] : this.error !== undefined ? wrapText(this.error, width).map((line) => theme.error(line)) : ['']),
        '',
        theme.dim('↑↓ choose · enter ok · esc cancel'),
      ];
    }
    return { title: this.confirming ? 'Delete files' : 'Remove a torrent', lines: lines.map((line) => truncate(line, width)) };
  }
}
