import { ControlClient } from '../control';
import { TorrentDetail } from '../summary';

interface DetailEvents {
  detail(detail: TorrentDetail): void;
  removed(infoHash: string): void;
}

/**
 * The detail of the one torrent whose show view is open, once a second, on a
 * connection of its own. The daemon ends a subscription only with its
 * connection, so closing that connection is how the show view unsubscribes:
 * the daemon then works out the detail of no torrent at all.
 *
 * It doesn't reconnect by itself. The dashboard's `DaemonFeed` notices when
 * the daemon is back, and the dashboard opens the detail again.
 */
export class DetailFeed {
  private client: ControlClient | undefined;
  /** Counts `open` and `close` calls, so that a connection that took a while to open for an earlier torrent is dropped. */
  private generation = 0;

  constructor(
    private readonly home: string,
    private readonly events: DetailEvents,
  ) {}

  /** Starts following `infoHash`, and stops following whatever was before. */
  open(infoHash: string): void {
    this.close();
    void this.connect(this.generation, infoHash);
  }

  close(): void {
    this.generation += 1;
    this.client?.close();
    this.client = undefined;
  }

  private async connect(generation: number, infoHash: string): Promise<void> {
    let client: ControlClient;
    try {
      client = await ControlClient.connect(this.home, { timeoutMs: 3000 });
    } catch {
      return; // the dashboard's own feed says the daemon is away
    }
    if (generation !== this.generation) {
      client.close();
      return;
    }
    this.client = client;
    try {
      await client.subscribe(
        ['torrent'],
        (event, data) => {
          if (generation !== this.generation || typeof data !== 'object' || data === null) return;
          const hash = (data as { infoHash?: unknown }).infoHash;
          if (hash !== infoHash) return;
          if (event === 'torrent') this.events.detail(data as TorrentDetail);
          else if (event === 'removed') this.events.removed(infoHash);
        },
        { id: infoHash },
      );
    } catch {
      // Removed in the meantime, or the daemon went away: the list says which.
    }
  }
}
