/** The settings dialog (Story 56), and how it changes `config.json`. */
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { loadSettings } from '../src/daemon';
import { changeSettings } from '../src/settings-file';
import { stripColor, visibleWidth } from '../src/text-width';
import { createTheme, PLAIN_THEME } from '../src/theme';
import { DaemonSettings, DEFAULT_SETTINGS } from '../src/torrent-manager';
import { overlay } from '../src/tui/dialog';
import { SettingsDialog, SettingsDialogOptions } from '../src/tui/settings-dialog';

let home: string;
let config: string;
beforeEach(async () => {
  home = await fs.mkdtemp(path.join(os.tmpdir(), 'bt-settings-'));
  config = path.join(home, 'config.json');
});
afterEach(async () => {
  await fs.rm(home, { recursive: true, force: true });
});

const saved = async (): Promise<unknown> => JSON.parse(await fs.readFile(config, 'utf8'));

describe('changing config.json', () => {
  it('keeps what it does not know, removes a setting, and leaves no temporary file', async () => {
    await fs.writeFile(config, JSON.stringify({ port: 7000, uploadLimit: 5, future: { a: 1 }, peerTimeout: 9 }));
    await fs.chmod(config, 0o640);
    await changeSettings(home, { port: 8000, uploadLimit: undefined, dht: false });
    expect(await saved()).toEqual({ port: 8000, future: { a: 1 }, peerTimeout: 9, dht: false });
    expect((await fs.stat(config)).mode & 0o777).toBe(0o640);
    expect(await fs.readdir(home)).toEqual(['config.json']);
  });

  it('creates it, readable only by the user', async () => {
    await changeSettings(home, { port: 1 });
    expect(await saved()).toEqual({ port: 1 });
    expect((await fs.stat(config)).mode & 0o777).toBe(0o600);
  });

  it("doesn't touch a file it can't read, or save a bad value", async () => {
    await fs.writeFile(config, '{"port": 7000,');
    await expect(changeSettings(home, { port: 1 })).rejects.toThrow('is not valid JSON');
    expect(await fs.readFile(config, 'utf8')).toBe('{"port": 7000,');
    await fs.writeFile(config, '{"port": 7000}');
    await expect(changeSettings(home, { port: 70_000 })).rejects.toThrow('"port" must be');
    expect(await saved()).toEqual({ port: 7000 });
  });

  it('writes through a symbolic link', async () => {
    const real = path.join(home, 'elsewhere.json');
    await fs.writeFile(real, '{}');
    await fs.symlink(real, config);
    await changeSettings(home, { port: 2 });
    expect((await fs.lstat(config)).isSymbolicLink()).toBe(true);
    expect(JSON.parse(await fs.readFile(real, 'utf8'))).toEqual({ port: 2 });
  });
});

describe('the settings dialog', () => {
  const flush = () => new Promise((resolve) => setTimeout(resolve, 60));
  const press = (d: SettingsDialog, ...keys: string[]) => keys.forEach((k) => d.handleKey(k));
  const type = (d: SettingsDialog, text: string) => press(d, ...text);
  const frame = (d: SettingsDialog, width = 79, height = 24) => overlay([], d, width, height, PLAIN_THEME).lines.map(stripColor).join('\n');

  async function open(overrides: Partial<SettingsDialogOptions> = {}) {
    const said: string[] = [];
    const restarted = jest.fn(async () => undefined);
    let running: DaemonSettings = await loadSettings(home).catch(() => DEFAULT_SETTINGS);
    const d = new SettingsDialog({
      home,
      homedir: home,
      defaultDir: Promise.resolve(path.join(home, 'Downloads')),
      running: async () => running,
      restart: async () => {
        await restarted();
        running = await loadSettings(home);
      },
      done: (message) => said.push(message),
      update: () => undefined,
      ...overrides,
    });
    await flush();
    return { d, said, restarted };
  }

  it('shows the settings in plain words, the technical ones under Advanced', async () => {
    await fs.writeFile(config, JSON.stringify({ maxActiveSeeds: 0, udp: false }));
    const { d } = await open();
    expect(frame(d)).toMatch(/Save folder +~\/Downloads[^]*Upload limit, KiB\/s +no limit[^]*Downloads at once +3[^]*Sharing at once +0[^]*\+ Advanced[^]*\[ Save \]/);
    expect(frame(d)).not.toMatch(/Port|DHT/);
    press(d, 'down', 'down', 'down', 'down', 'enter');
    expect(frame(d)).toMatch(/❯ - Advanced[^]*Port +6881[^]*\[ \] DHT[^\n]*\(needs UDP\)[^]*\[ \] UDP[^]*\[ \] Ask the router/);
    press(d, 'down', 'down', 'enter'); // DHT: nothing without UDP
    press(d, 'down', 'enter'); // UDP
    expect(frame(d)).toMatch(/\[x\] DHT[^]*\[x\] UDP[^]*\[x\] Ask the router/);
  });

  it('saves only what changed, and says what applies', async () => {
    await fs.writeFile(config, '{"peerTimeout": 9}');
    const { d, said } = await open();
    press(d, 'ctrl-u');
    type(d, '~/Films');
    press(d, 'enter', 'enter');
    type(d, '2');
    press(d, 'down', 'down', 'down', 'enter');
    await flush();
    expect(await saved()).toEqual({ peerTimeout: 9, downloadDir: path.join(home, 'Films'), maxActiveDownloads: 2 });
    expect(said).toEqual(['Saved. New torrents go to ~/Films.']);
    expect(d.closed).toBe(true);

    // Empty again: the usual value, and no key left behind.
    const again = await open();
    press(again.d, 'down', 'down', 'ctrl-u', 'down', 'down', 'down', 'enter');
    await flush();
    expect(await saved()).toEqual({ peerTimeout: 9, downloadDir: path.join(home, 'Films') });
  });

  it('explains wrong values next to their fields, and saves nothing', async () => {
    await fs.writeFile(path.join(home, 'a-file'), '');
    const { d, said } = await open();
    press(d, 'ctrl-u');
    type(d, '~/a-file');
    press(d, 'down');
    type(d, '-5');
    press(d, 'down', 'down', 'down', 'enter', 'down', 'ctrl-u');
    type(d, '99999');
    press(d, 'up', 'enter'); // Advanced closed again
    press(d, 'down', 'enter');
    await flush();
    expect(frame(d)).toMatch(/❯ Save folder[^\n]*\n[^\n]*That's a file, not a folder\.[^]*Upload limit[^\n]*\n[^\n]*Type a whole number[^]*Port[^\n]*\n[^\n]*from 0 to 65535/);
    expect(d.closed).toBe(false);
    expect(said).toEqual([]);
    await expect(fs.access(config)).rejects.toThrow();
    press(d, 'ctrl-u');
    type(d, 'relative');
    press(d, 'shift-tab', 'down', 'down', 'down', 'down', 'down', 'down', 'down', 'down', 'down', 'enter');
    await flush();
    expect(frame(d)).toContain('Type the whole path');
    press(d, 'escape');
    await expect(fs.access(config)).rejects.toThrow();
  });

  it('offers a restart when one is needed, now or the next time', async () => {
    const { d, said, restarted } = await open();
    press(d, 'down');
    type(d, '100');
    press(d, 'down', 'down', 'down', 'down', 'enter');
    await flush();
    expect(frame(d)).toMatch(/A restart is needed for the upload limit\.[^]*❯ Restart now[^]*Later/);
    press(d, 'down', 'enter');
    expect(d.closed).toBe(true);
    expect(restarted).not.toHaveBeenCalled();
    expect(said[0]).toMatch(/after a restart/);

    const again = await open({ running: async () => ({ ...DEFAULT_SETTINGS }) });
    press(again.d, 'up', 'down', 'down', 'down', 'down', 'down', 'enter'); // Save, with nothing changed
    await flush();
    expect(frame(again.d)).toContain('Restart now');
    press(again.d, 'enter');
    await flush();
    expect(again.restarted).toHaveBeenCalledTimes(1);
    expect(again.said).toEqual(['Restarted with the new settings. Your torrents carry on.']);

    const failing = await open({ running: async () => ({ ...DEFAULT_SETTINGS }), restart: async () => Promise.reject(new Error('no')) });
    press(failing.d, 'down', 'down', 'down', 'down', 'down', 'enter');
    await flush();
    press(failing.d, 'enter');
    await flush();
    expect(frame(failing.d)).toContain('Could not restart: no');
  });

  it('leaves a damaged file alone, and says so', async () => {
    await fs.writeFile(config, '{oops');
    const { d } = await open();
    expect(frame(d)).toMatch(/is not valid JSON[^]*Nothing was changed\./);
    press(d, 'down', 'enter');
    expect(d.closed).toBe(true);
    expect(await fs.readFile(config, 'utf8')).toBe('{oops');
  });

  it('keeps the chosen field in view in small terminals, and never draws too wide', async () => {
    const { d } = await open();
    press(d, 'down', 'down', 'down', 'down', 'enter');
    for (const [width, height] of [[79, 24], [39, 12], [30, 8], [10, 4]] as const) {
      press(d, ...Array.from({ length: 12 }, () => 'up'));
      for (let i = 0; i < 11; i += 1) {
        for (const theme of [PLAIN_THEME, createTheme(true)]) {
          const { lines, cursor } = overlay([], d, width, height, theme);
          expect(lines.length).toBeLessThanOrEqual(height);
          for (const line of lines) expect(visibleWidth(line)).toBeLessThanOrEqual(width);
          if (width >= 30) expect(lines.map(stripColor).join('\n')).toContain('❯');
          if (cursor) expect(stripColor(lines[cursor.row] as string)).toContain('❯');
        }
        press(d, 'down');
      }
    }
  });
});
