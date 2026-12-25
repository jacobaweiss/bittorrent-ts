import * as fs from 'fs/promises';
import { ControlClient, RemoteError } from '../control';
import { errorMessage } from '../errors';
import { displayName, displayPath, torrentLabel } from '../list-view';
import { TorrentSummary } from '../summary';
import { visibleWidth } from '../text-width';
import { printable, Theme } from '../theme';
import {
  addTorrent,
  Backend,
  canResume,
  defaultOutputDir,
  pauseOrResume,
  pauseTorrent,
  remoteBackend,
  removeTorrent,
  resumeTorrent,
} from '../torrent-actions';
import { isMagnetLink } from '../magnet';
import { downloadsFolder } from '../paths';
import { AddDialog } from './add-dialog';
import { ConfirmDialog } from './confirm-dialog';
import { Dialog } from './dialog';
import { Key } from './keys';
import { RemoveDialog } from './remove-dialog';
import { truncatePath } from './show-tabs';

/** The keys that act on torrents, in the list and the show view alike, for the `?` overlay. */
export const ACTION_HELP: ReadonlyArray<[string, string]> = [
  ['p', 'Pause or resume it'],
  ['P  R', 'Pause every torrent, resume every torrent; asks first'],
  ['a', 'Add a torrent file or a magnet link'],
  ['d  Delete', 'Remove it; its files are kept unless you say otherwise'],
  ['o  O', 'Show where it is saved; O opens the folder'],
  ['+  -', 'Download it sooner or later than the others'],
  ['F', 'Start it now, without waiting its turn'],
];

/** A status line message: text, or text that fits the width it's shown in. */
export type Message = string | ((width: number) => string);

/** What the actions need from the dashboard. */
export interface ActionHost {
  home: string;
  theme: Theme;
  /** Where relative paths typed into the add dialog start. */
  cwd: string;
  /** For the home directory, where Downloads is. */
  env?: NodeJS.ProcessEnv;
  /** Every torrent, as last seen: for `P` and `R`. */
  torrents(): readonly TorrentSummary[];
  say(message: Message): void;
  openDialog(dialog: Dialog): void;
  /** The torrent was removed by the user: leave its show view, if open, without saying so again. */
  forget(infoHash: string): void;
  /** Shows `dir` in the file manager; false without a display. */
  openFolder(dir: string, onError: (err: Error) => void): boolean;
  update(): void;
}

/**
 * What `p`, `P`, `R`, `a`, `d`, `o`, `O`, `+`, `-` and `F` do (Story 43).
 * Each is sent to the daemon, and the screen changes with its next snapshot
 * rather than by guessing; the status line says what happened.
 */
export class Actions {
  constructor(private readonly host: ActionHost) {}

  /** Acts on `key` if it's an action, on `target`, the selected or open torrent. False for other keys. */
  handleKey(key: Key, target: TorrentSummary | undefined): boolean {
    switch (key) {
      case 'a':
        this.add();
        return true;
      case 'P':
        this.pauseAll();
        return true;
      case 'R':
        this.resumeAll();
        return true;
      case 'p':
      case 'd':
      case 'delete':
      case 'o':
      case 'O':
      case '+':
      case '-':
      case 'F':
        if (target) this.on(key, target);
        else this.host.say(this.host.theme.dim('No torrent selected.'));
        return true;
      default:
        return false;
    }
  }

  private on(key: Key, t: TorrentSummary): void {
    switch (key) {
      case 'p': {
        const what = pauseOrResume(t);
        void this.run(t, what, (backend) => (what === 'resume' ? resumeTorrent : pauseTorrent)(backend, t, this.host.theme));
        break;
      }
      case 'd':
      case 'delete':
        this.remove(t);
        break;
      case 'o':
        this.showPath(t);
        break;
      case 'O':
        void this.openFolder(t);
        break;
      case '+':
      case '-': {
        const way = key === '+' ? 'up' : 'down';
        void this.queue(t, 'queue', { move: way }, `${torrentLabel(t, this.host.theme)} now comes ${key === '+' ? 'sooner' : 'later'}.`);
        break;
      }
      default: // F
        void this.queue(t, 'forceStart', {}, `Starting ${torrentLabel(t, this.host.theme)} now, without waiting its turn.`);
        break;
    }
  }

  /** One request to the daemon, on a connection of its own. */
  private async withDaemon<T>(use: (backend: Backend) => Promise<T>): Promise<T> {
    const backend = remoteBackend(await ControlClient.connect(this.host.home, { timeoutMs: 3000 }));
    try {
      return await use(backend);
    } finally {
      await backend.close();
    }
  }

  /** Runs `action` on `t`, and says what it says, or why it failed. */
  private async run(t: TorrentSummary, what: string, action: (backend: Backend) => Promise<string>): Promise<void> {
    try {
      this.host.say(await this.withDaemon(action));
    } catch (err) {
      this.host.say(this.couldNot(what, t, err));
    }
    this.host.update();
  }

  private couldNot(what: string, t: TorrentSummary, err: unknown): string {
    return this.host.theme.error(`Could not ${what} ${displayName(t)}: ${printable(errorMessage(err))}`);
  }

  /** `P` and `R`: every torrent it would change, one at a time, after asking. */
  private pauseAll(): void {
    const wanted = (t: TorrentSummary): boolean => t.state !== 'done' && t.desired !== 'paused';
    this.askForAll(wanted, 'pause', 'Nothing to pause: every torrent is paused or finished.', 'They stop downloading and sharing until you resume them.', (chosen) =>
      this.all(chosen, 'pause', 'Paused', (backend, t) => backend.pause(t.infoHash)),
    );
  }

  private resumeAll(): void {
    const wanted = (t: TorrentSummary): boolean => canResume(t, true);
    this.askForAll(wanted, 'resume', 'Nothing to resume: every torrent is running or finished.', 'This includes torrents you paused one by one.', (chosen) =>
      this.all(chosen, 'resume', 'Resumed', (backend, t) => backend.resume(t.infoHash)),
    );
  }

  /** Asks about the torrents that are `wanted` now, and acts on those of them that still are after the answer. */
  private askForAll(wanted: (t: TorrentSummary) => boolean, what: 'pause' | 'resume', nothing: string, about: string, act: (chosen: TorrentSummary[]) => Promise<void>): void {
    const asked = this.host.torrents().filter(wanted);
    if (asked.length === 0) {
      this.host.say(this.host.theme.dim(nothing));
      return;
    }
    const verb = what === 'pause' ? 'Pause' : 'Resume';
    const hashes = new Set(asked.map((t) => t.infoHash));
    this.host.openDialog(
      new ConfirmDialog({
        title: `${verb} all`,
        question: asked.length === 1 ? `${verb} "${displayName(asked[0] as TorrentSummary)}"? It is the only one to ${what}.` : `${verb} ${asked.length} torrents?`,
        about,
        yes: asked.length === 1 ? `${verb} it` : `${verb} all ${asked.length}`,
        run: () => void act(this.host.torrents().filter((t) => hashes.has(t.infoHash) && wanted(t))),
      }),
    );
  }

  private async all(
    chosen: TorrentSummary[],
    what: string,
    did: string,
    act: (backend: Backend, t: TorrentSummary) => Promise<unknown>,
  ): Promise<void> {
    const { theme } = this.host;
    let done = 0;
    let failure: string | undefined;
    try {
      await this.withDaemon(async (backend) => {
        for (const t of chosen) {
          try {
            await act(backend, t);
            done += 1;
          } catch (err) {
            failure ??= this.couldNot(what, t, err);
          }
        }
      });
    } catch (err) {
      failure = theme.error(`Could not ${what} them: ${printable(errorMessage(err))}`);
    }
    const count = `${done} ${done === 1 ? 'torrent' : 'torrents'}`;
    const color = did === 'Paused' ? theme.warning : theme.good;
    this.host.say(failure === undefined ? `${color(did)} ${count}.` : done > 0 ? `${color(did)} ${count}. ${failure}` : failure);
    this.host.update();
  }

  /** Something pasted or dropped on the screen: a torrent to add, in the dialog, to look at before Enter. */
  paste(text: string): void {
    const source = text.trim();
    if (isMagnetLink(source) || /\.torrent['"]?$/i.test(source)) this.add(source);
    else this.host.say(this.host.theme.dim("That isn't a magnet link or a .torrent file."));
  }

  /** Opens the add dialog, with `source` filled in if given. */
  add(source = ''): void {
    const { home, cwd, theme, env } = this.host;
    this.host.openDialog(
      new AddDialog({
        cwd,
        source,
        // Not the directory the terminal happens to be in, as for the shell's `add`.
        outputDir: downloadsFolder(env && { env }).then((downloads) => defaultOutputDir(home, downloads ?? cwd)),
        add: (request) => this.withDaemon((backend) => addTorrent(backend, request, theme)),
        done: (message) => this.host.say(message),
        update: () => this.host.update(),
      }),
    );
  }

  private remove(t: TorrentSummary): void {
    const { theme } = this.host;
    const dialog = new RemoveDialog({
      torrent: t,
      files: () => this.withDaemon((backend) => backend.files(t.infoHash)),
      remove: async (deleteFiles) => {
        const message = await this.withDaemon((backend) => removeTorrent(backend, t, deleteFiles, theme));
        this.host.forget(t.infoHash);
        return message;
      },
      done: (message) => this.host.say(message),
      update: () => this.host.update(),
    });
    this.host.openDialog(dialog);
  }

  /** `o`: where it's saved, or will be, shortened in the middle to fit, rather than losing its name. */
  private showPath(t: TorrentSummary): void {
    const where = displayPath(t.outputPath ?? t.outputDir);
    const label = `${torrentLabel(t, this.host.theme)} is saved in `;
    this.host.say((width) => {
      const room = width - visibleWidth(label);
      return room >= 20 ? label + truncatePath(where, room) : truncatePath(where, Math.max(1, width));
    });
  }

  /** `O`: the folder with its files, in Finder, Explorer or the desktop's file manager. */
  private async openFolder(t: TorrentSummary): Promise<void> {
    const { theme } = this.host;
    // The torrent's own folder if it has one, otherwise the folder its file is in.
    const own = t.outputPath !== undefined && (await fs.stat(t.outputPath).then((s) => s.isDirectory(), () => false));
    const dir = own ? (t.outputPath as string) : t.outputDir;
    const where = displayPath(dir);
    if (!(await fs.stat(dir).then(() => true, () => false))) {
      this.host.say(`Nothing saved yet; it goes in ${where}`);
    } else if (this.host.openFolder(dir, (err) => {
      this.host.say(theme.error(`Could not open the folder: ${printable(errorMessage(err))}. It's ${where}`));
      this.host.update();
    })) {
      this.host.say(`Opened ${where}`);
    } else {
      this.host.say(`No display to open it on. It's in ${where}`);
    }
    this.host.update();
  }

  /** `+`, `-` and `F`: Story 45's download queue, if this daemon has it. */
  private async queue(t: TorrentSummary, method: string, params: Record<string, unknown>, success: string): Promise<void> {
    const { theme } = this.host;
    try {
      const client = await ControlClient.connect(this.host.home, { timeoutMs: 3000 });
      try {
        await client.call(method, { id: t.infoHash, ...params });
      } finally {
        client.close();
      }
      this.host.say(success);
    } catch (err) {
      if (err instanceof RemoteError && err.code === 'unknown-method') {
        this.host.say(theme.warning("Changing the order isn't available in this version."));
      } else {
        this.host.say(this.couldNot(method === 'queue' ? 'move' : 'start', t, err));
      }
    }
    this.host.update();
  }
}
