import { spawn as nodeSpawn } from 'child_process';

/**
 * The program that shows a folder in the desktop's file manager, or
 * undefined when there's no desktop to show it on: over SSH on a Mac, or
 * on Linux and the BSDs without `DISPLAY` or `WAYLAND_DISPLAY`.
 */
export function folderOpener(platform: NodeJS.Platform = process.platform, env: NodeJS.ProcessEnv = process.env): string | undefined {
  if (platform === 'darwin') return env['SSH_CONNECTION'] || env['SSH_TTY'] ? undefined : 'open';
  if (platform === 'win32') return 'explorer';
  return env['DISPLAY'] || env['WAYLAND_DISPLAY'] ? 'xdg-open' : undefined;
}

export interface OpenFolderOptions {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  spawn?: typeof nodeSpawn;
}

/**
 * Shows `dir` in the file manager, without waiting for it: the program runs
 * on its own, and `onError` hears if it couldn't start. False when there's
 * no display to show it on.
 */
export function openFolder(dir: string, onError: (err: Error) => void, { platform, env, spawn = nodeSpawn }: OpenFolderOptions = {}): boolean {
  const opener = folderOpener(platform, env);
  if (opener === undefined) return false;
  try {
    const child = spawn(opener, [dir], { detached: true, stdio: 'ignore' });
    child.once('error', onError);
    child.unref();
  } catch (err) {
    onError(err as Error);
  }
  return true;
}
