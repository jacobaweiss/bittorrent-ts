import { FailureError } from './errors';
import { parseHostPort } from './dht';
import { isConnectablePeer, normalizePeerIp, PeerAddress } from './tracker';

/** What a `magnet:` link says about a torrent (BEP 9). */
export interface MagnetLink {
  infoHash: Buffer;
  infoHashHex: string;
  /** `dn`: a name to show until the metadata arrives. Untrusted. */
  displayName?: string;
  /** `tr`: tracker URLs. */
  trackers: string[];
  /** `x.pe`: peers to try. */
  peers: PeerAddress[];
}

const BASE32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

export function isMagnetLink(value: string): boolean {
  return /^magnet:/i.test(value);
}

/** Decodes the 32 base32 characters (RFC 4648) that make up a 20-byte info hash. */
function decodeBase32Hash(text: string): Buffer {
  let bits = 0n;
  for (const char of text.toUpperCase()) {
    bits = (bits << 5n) | BigInt(BASE32_ALPHABET.indexOf(char));
  }
  return Buffer.from(bits.toString(16).padStart(40, '0'), 'hex');
}

function parseExactTopic(topics: string[]): Buffer {
  for (const topic of topics) {
    const hash = /^urn:btih:(.*)$/i.exec(topic)?.[1];
    if (hash === undefined) {
      continue;
    }
    if (/^[0-9a-f]{40}$/i.test(hash)) {
      return Buffer.from(hash, 'hex');
    }
    if (/^[a-z2-7]{32}$/i.test(hash)) {
      return decodeBase32Hash(hash);
    }
    throw new Error(`info hash "${hash}" must be 40 hex or 32 base32 characters`);
  }
  if (topics.some((topic) => /^urn:btmh:/i.test(topic))) {
    throw new Error('BitTorrent v2 magnet links are not supported');
  }
  throw new Error('it has no "xt=urn:btih:<info hash>"');
}

/**
 * Parses a `magnet:?xt=urn:btih:...` link. Throws if it has no usable v1 info
 * hash. Bad `x.pe` entries are skipped, as they're only hints.
 */
export function parseMagnetLink(link: string): MagnetLink {
  const match = /^magnet:\?(.*)$/is.exec(link.trim());
  if (!match) {
    throw new FailureError('bad-link', 'Invalid magnet link: expected "magnet:?xt=urn:btih:..."');
  }
  // Several values may be numbered: `tr.1=...&tr.2=...`.
  const values = new Map<string, string[]>();
  for (const [name, value] of new URLSearchParams(match[1])) {
    const key = name.toLowerCase().replace(/\.\d+$/, '');
    values.set(key, [...(values.get(key) ?? []), value]);
  }
  let infoHash: Buffer;
  try {
    infoHash = parseExactTopic(values.get('xt') ?? []);
  } catch (err) {
    throw new FailureError('bad-link', `Invalid magnet link: ${(err as Error).message}`);
  }
  const peers = (values.get('x.pe') ?? []).flatMap((entry): PeerAddress[] => {
    try {
      const { host, port } = parseHostPort(entry);
      const peer = { ip: normalizePeerIp(host), port };
      return isConnectablePeer(peer) ? [peer] : [];
    } catch {
      return [];
    }
  });
  const displayName = values.get('dn')?.[0];
  return {
    infoHash,
    infoHashHex: infoHash.toString('hex'),
    trackers: [...new Set(values.get('tr') ?? [])],
    peers,
    ...(displayName && { displayName }),
  };
}
