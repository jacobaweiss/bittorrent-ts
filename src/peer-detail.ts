/** A peer's speed is averaged over this many seconds. */
const RATE_WINDOW_SECONDS = 5;

/**
 * Counts bytes and how fast they came, in one-second buckets. Adding is a
 * few arithmetic steps, cheap enough for every block; the rate is worked out
 * only when someone asks.
 */
export class RateMeter {
  total = 0;
  private readonly buckets = new Float64Array(RATE_WINDOW_SECONDS);
  private second: number;
  private readonly since: number;

  constructor(now = Date.now()) {
    this.since = now;
    this.second = Math.floor(now / 1000);
  }

  add(bytes: number, now = Date.now()): void {
    this.roll(now);
    const at = this.second % RATE_WINDOW_SECONDS;
    this.buckets[at] = (this.buckets[at] as number) + bytes;
    this.total += bytes;
  }

  /** Bytes per second over the last few seconds. */
  rate(now = Date.now()): number {
    this.roll(now);
    let sum = 0;
    for (const bytes of this.buckets) sum += bytes;
    // The current second has only just begun; a new meter has less history.
    const span = Math.min((RATE_WINDOW_SECONDS - 1) * 1000 + (now % 1000), now - this.since);
    return (sum * 1000) / Math.max(span, 1000);
  }

  /** Empties the buckets of the seconds that have passed since the last call. */
  private roll(now: number): void {
    const second = Math.floor(now / 1000);
    if (second <= this.second) return;
    const passed = Math.min(second - this.second, RATE_WINDOW_SECONDS);
    for (let i = 1; i <= passed; i += 1) {
      this.buckets[(this.second + i) % RATE_WINDOW_SECONDS] = 0;
    }
    this.second = second;
  }
}

/** Two-letter codes of Azureus-style peer IDs (`-qB4650-…`). */
const AZUREUS_CLIENTS: Record<string, string> = {
  AG: 'Ares',
  AZ: 'Vuze',
  BC: 'BitComet',
  BI: 'BiglyBT',
  BT: 'BitTorrent',
  DE: 'Deluge',
  FD: 'Free Download Manager',
  FW: 'FrostWire',
  KT: 'KTorrent',
  LT: 'libtorrent',
  lt: 'rTorrent',
  PI: 'PicoTorrent',
  qB: 'qBittorrent',
  SD: 'Thunder',
  TR: 'Transmission',
  UM: 'µTorrent Mac',
  UT: 'µTorrent',
  UW: 'µTorrent Web',
  WW: 'WebTorrent',
  XL: 'Xunlei',
};

/** First letters of Shadow-style peer IDs (`S58B-----…`). */
const SHADOW_CLIENTS: Record<string, string> = {
  A: 'ABC',
  O: 'Osprey Permaseed',
  Q: 'BTQueue',
  R: 'Tribler',
  S: 'Shadow',
  T: 'BitTornado',
  U: 'UPnP NAT BitTorrent',
};

const SHADOW_DIGITS = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz.';

/**
 * A peer's client and version: what it said in its extension handshake (`v`,
 * untrusted, kept as sent), or else what its peer ID's prefix says, by the
 * common Azureus, Shadow and Mainline conventions. `undefined` if neither says.
 * What's decoded from a peer ID is plain ASCII.
 */
export function clientName(peerId: Buffer, version?: string): string | undefined {
  if (version !== undefined && version !== '') return version;
  const id = peerId.toString('latin1');
  const azureus = /^-([A-Za-z]{2})([0-9A-Za-z]{4})-/.exec(id);
  if (azureus) {
    const [, code = '', digits = ''] = azureus;
    return `${AZUREUS_CLIENTS[code] ?? code} ${versionOf([...digits].map((c) => (/\d/.test(c) ? Number(c) : c)))}`;
  }
  const mainline = /^M(\d{1,2})-(\d{1,2})-(\d{1,2})-/.exec(id);
  if (mainline) {
    return `BitTorrent ${mainline.slice(1).join('.')}`;
  }
  const shadow = /^([A-Z])([0-9A-Za-z.]{1,5})-*/.exec(id);
  const name = shadow && SHADOW_CLIENTS[shadow[1] ?? ''];
  if (shadow && name && id.slice(6, 9) === '---') {
    return `${name} ${versionOf([...(shadow[2] ?? '')].map((c) => SHADOW_DIGITS.indexOf(c)))}`;
  }
  return undefined;
}

/** `4.6.5` from [4, 6, 5, 0]: trailing zeros dropped, but at least two parts. */
function versionOf(parts: Array<number | string>): string {
  while (parts.length > 2 && parts[parts.length - 1] === 0) parts.pop();
  return parts.join('.');
}
