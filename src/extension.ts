import { asBuffer, asDict, asNumber, BencodeDict, decode, decodePrefix, encode } from './bencode';
import { isConnectablePeer, parseCompactPeers, parseCompactPeers6, PeerAddress } from './tracker';

/**
 * Extension protocol (BEP 10), peer exchange (BEP 11), and metadata exchange (BEP 9).
 *
 * After the BitTorrent handshake, peers that both set the extension bit swap
 * an "extended handshake" (extended id 0): a bencoded dictionary whose `m`
 * maps extension names to the message ids the sender wants them sent as.
 */

export const EXTENDED_HANDSHAKE_ID = 0;
/** The extended id we ask peers to send `ut_pex` messages with. */
export const UT_PEX_ID = 1;
/** The extended id we ask peers to send `ut_metadata` messages with. */
export const UT_METADATA_ID = 2;
/** The info dictionary is sent in pieces of this size. */
export const METADATA_PIECE_LENGTH = 16384;
/** Most addresses read from one PEX message. */
export const MAX_PEX_PEERS = 200;
/**
 * Ignore PEX messages that come sooner than this after the last one. BEP 11
 * allows one a minute; the 5 s of slack is for messages delayed on the way.
 */
export const MIN_PEX_INTERVAL_MS = 55_000;
const MAX_CLIENT_NAME_LENGTH = 64;

export interface ExtendedHandshakeOptions {
  /** Accept `ut_pex` messages. */
  pex: boolean;
  /** Accept `ut_metadata` messages. Default `false`. */
  metadata?: boolean;
  version: string;
  /** Outstanding requests we allow. */
  reqq: number;
  /** The port we accept connections on, if any. */
  port?: number;
}

export interface ExtendedHandshake {
  /** Extension name to the message id the peer uses for it. Disabled extensions (id 0) are left out. */
  extensions: Map<string, number>;
  /** How many outstanding requests the peer allows. */
  reqq?: number;
  /** Size of the peer's info dictionary in bytes, if it has one to share. */
  metadataSize?: number;
  /** Client name and version, made safe to print. */
  version?: string;
}

/** Encodes the payload of our extended handshake. */
export function encodeExtendedHandshake(options: ExtendedHandshakeOptions): Buffer {
  return encode({
    m: { ...(options.pex && { ut_pex: UT_PEX_ID }), ...(options.metadata && { ut_metadata: UT_METADATA_ID }) },
    v: options.version,
    reqq: options.reqq,
    p: options.port,
  });
}

/** Parses a peer's extended handshake. Malformed optional fields are ignored. */
export function parseExtendedHandshake(payload: Buffer): ExtendedHandshake {
  const dict = asDict(decode(payload), 'extended handshake');
  const extensions = new Map<string, number>();
  const m = dict['m'];
  if (typeof m === 'object' && m !== null && !Array.isArray(m) && !Buffer.isBuffer(m)) {
    for (const [name, id] of Object.entries(m as BencodeDict)) {
      if (typeof id === 'number' && Number.isInteger(id) && id > 0 && id <= 0xff) {
        extensions.set(name, id);
      }
    }
  }
  const result: ExtendedHandshake = { extensions };
  const reqq = dict['reqq'];
  if (typeof reqq === 'number' && Number.isInteger(reqq) && reqq > 0) {
    result.reqq = reqq;
  }
  const metadataSize = dict['metadata_size'];
  if (typeof metadataSize === 'number' && Number.isInteger(metadataSize) && metadataSize > 0) {
    result.metadataSize = metadataSize;
  }
  if (Buffer.isBuffer(dict['v'])) {
    // The name is shown with -v: drop control characters so a peer can't send terminal escapes.
    const version = dict['v'].toString('utf8').replace(/[\u0000-\u001f\u007f-\u009f]/g, '').slice(0, MAX_CLIENT_NAME_LENGTH);
    if (version !== '') {
      result.version = version;
    }
  }
  return result;
}

/**
 * Parses a `ut_pex` message into the peers it adds (`added` and `added6`), at
 * most `MAX_PEX_PEERS`. `dropped` peers and the `.f` flags are ignored: a peer
 * that someone else dropped may still be useful to us.
 */
export function parsePex(payload: Buffer): PeerAddress[] {
  const dict = asDict(decode(payload), 'ut_pex');
  const peers = [
    ...(dict['added'] === undefined ? [] : parseCompactPeers(asBuffer(dict['added'], 'added'))),
    ...(dict['added6'] === undefined ? [] : parseCompactPeers6(asBuffer(dict['added6'], 'added6'))),
  ];
  return peers.slice(0, MAX_PEX_PEERS).filter(isConnectablePeer);
}

const METADATA_MESSAGE_TYPES = ['request', 'data', 'reject'] as const;

export interface MetadataMessage {
  type: (typeof METADATA_MESSAGE_TYPES)[number];
  piece: number;
  /** The piece's bytes; empty unless `type` is `data`. */
  data: Buffer;
}

/** Encodes a `ut_metadata` request for one piece of the info dictionary. */
export function encodeMetadataRequest(piece: number): Buffer {
  return encode({ msg_type: METADATA_MESSAGE_TYPES.indexOf('request'), piece });
}

/** Encodes a `ut_metadata` refusal: we don't have that piece. */
export function encodeMetadataReject(piece: number): Buffer {
  return encode({ msg_type: METADATA_MESSAGE_TYPES.indexOf('reject'), piece });
}

/** Parses a `ut_metadata` message: a dictionary, followed by the bytes themselves for `data`. */
export function parseMetadataMessage(payload: Buffer): MetadataMessage {
  const { value, rest } = decodePrefix(payload);
  const dict = asDict(value, 'ut_metadata');
  const type = METADATA_MESSAGE_TYPES[asNumber(dict['msg_type'], 'msg_type')];
  const piece = asNumber(dict['piece'], 'piece');
  if (type === undefined || !Number.isInteger(piece) || piece < 0) {
    throw new Error('Invalid ut_metadata message');
  }
  return { type, piece, data: type === 'data' ? Buffer.from(rest) : Buffer.alloc(0) };
}
