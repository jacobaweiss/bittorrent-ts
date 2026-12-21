import { ControlClient, NotRunningError } from './control';
import type { Command } from './commands';
import type { DaemonInfo } from './daemon';
import { DaemonSettings } from './torrent-manager';

/** What the running daemon says about itself, or undefined if none is running. */
export async function daemonInfo(home: string): Promise<DaemonInfo | undefined> {
  let client: ControlClient;
  try {
    client = await ControlClient.connect(home, { timeoutMs: 3000 });
  } catch (err) {
    if (err instanceof NotRunningError) return undefined;
    throw err;
  }
  try {
    return await client.call<DaemonInfo>('status');
  } finally {
    client.close();
  }
}

/** The daemon's settings in a few words each. */
export function describeDaemonSettings(settings: DaemonSettings): string[] {
  const onOff = (on: boolean): string => (on ? 'on' : 'off');
  const limit = settings.uploadLimit === undefined ? 'none' : settings.uploadLimit === 0 ? 'no uploads' : `${settings.uploadLimit} KiB/s`;
  return [
    `Port ${settings.port === 0 ? 'any' : settings.port}`,
    `DHT ${onOff(settings.dht)}`,
    `UDP ${onOff(settings.udp)}`,
    `Port mapping ${onOff(settings.mapPort)}`,
    `Upload limit ${limit}`,
  ];
}

/** add, list, show, pause, resume, remove (Story 39). */
export const LIBRARY_COMMANDS: Command[] = [];
