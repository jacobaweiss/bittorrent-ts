import * as fs from 'fs/promises';
import { parseSettings, readSettingsFile, SETTING_KEYS } from './daemon';
import { ensureStateHome, statePaths } from './paths';
import { DaemonSettings } from './torrent-manager';

/** The settings in `raw`, leaving out keys this version doesn't know. Throws for bad values. */
export function knownSettings(raw: Record<string, unknown>, where?: string): DaemonSettings {
  return parseSettings(Object.fromEntries(Object.entries(raw).filter(([key]) => SETTING_KEYS.includes(key))), where);
}

/**
 * Changes some settings in `config.json`, `undefined` removing one, and
 * keeps everything else in it, also what this version doesn't know. The file
 * is read again first, as it may have been edited meanwhile, and replaced in
 * one step. One that can't be read, or would hold a bad value, isn't touched.
 */
export async function changeSettings(home: string, changes: Record<string, unknown>): Promise<void> {
  const raw = { ...(await readSettingsFile(home)), ...changes };
  for (const key of Object.keys(changes)) if (changes[key] === undefined) delete raw[key];
  const { config } = statePaths(home);
  knownSettings(raw, config);
  await ensureStateHome(home);
  // Through a link, as people who keep their settings elsewhere have: replacing the link would cut it off.
  const file = await fs.realpath(config).catch(() => config);
  const mode = await fs.stat(file).then((s) => s.mode & 0o777, () => 0o600);
  const temp = `${file}.${process.pid}.tmp`;
  try {
    const handle = await fs.open(temp, 'w', mode);
    try {
      await handle.writeFile(`${JSON.stringify(raw, null, 2)}\n`);
      await handle.sync();
    } finally {
      await handle.close();
    }
    await fs.rename(temp, file);
  } catch (err) {
    await fs.rm(temp, { force: true }).catch(() => undefined);
    throw err;
  }
}
