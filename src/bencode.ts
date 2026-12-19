export type BencodeDict = Record<string, unknown>;

enum Delimiters {
  i = 0x69,
  e = 0x65,
  l = 0x6c,
  d = 0x64,
  colon = 0x3a,
}

interface DecodeResult {
  value: any;
  rest: Buffer;
}

function encodeString(data: string): Buffer {
  const bytes = Buffer.from(data);

  return Buffer.concat([
    Buffer.from(bytes.length.toString()),
    Buffer.from(':'),
    bytes,
  ]);
}

function encodeInteger(data: number): Buffer {
  return Buffer.from(`i${data}e`);
}

function encodeList(data: any[]): Buffer {
  const buffers = data.map((obj) => _encode(obj));
  return Buffer.concat([
    Buffer.from([Delimiters.l]),
    ...buffers,
    Buffer.from([Delimiters.e]),
  ]);
}

function encodeBuffer(data: Buffer): Buffer {
  return Buffer.concat([
    Buffer.from(data.length.toString(), 'ascii'),
    Buffer.from(':', 'ascii'),
    data,
  ]);
}

function encodeObject(data: any): Buffer {
  const buffers: Buffer[] = [Buffer.from('d', 'ascii')];

  const sortedKeys = Object.keys(data).sort((a, b) =>
    Buffer.compare(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8')),
  );

  for (const k of sortedKeys) {
    if (data[k] === undefined) continue;
    buffers.push(encodeString(k));
    buffers.push(_encode(data[k]));
  }

  buffers.push(Buffer.from('e', 'ascii'));
  return Buffer.concat(buffers);
}

function _encode(data: any): Buffer {
  if (Buffer.isBuffer(data)) {
    return encodeBuffer(data);
  }

  switch (typeof data) {
    case 'string':
      return encodeString(data);
    case 'number':
      return encodeInteger(data);
    case 'object':
      if (data === null) {
        throw new Error('Cannot bencode null');
      }
      if (Array.isArray(data)) {
        return encodeList(data);
      }
      return encodeObject(data);
    default:
      throw new Error(`Unsupported type for bencoding: ${typeof data}`);
  }
}

function decodeString(data: Buffer): DecodeResult {
  const colonIdx = data.indexOf(Delimiters.colon);
  if (colonIdx === -1) {
    throw new Error('Invalid bencoded string: missing colon');
  }

  const lenStr = data.subarray(0, colonIdx).toString('ascii');
  if (!/^(0|[1-9]\d*)$/.test(lenStr)) {
    throw new Error(`Invalid bencoded string length: "${lenStr}"`);
  }

  const len = parseInt(lenStr, 10);
  const start = colonIdx + 1;
  const end = start + len;

  if (end > data.length) {
    throw new Error('Invalid bencoded string: unexpected end of data');
  }

  return {
    value: data.subarray(start, end),
    rest: data.subarray(end),
  };
}

function decodeNumber(data: Buffer): DecodeResult {
  const endIdx = data.indexOf(Delimiters.e);
  if (endIdx === -1) {
    throw new Error('Invalid bencoded integer: missing closing "e"');
  }

  const numStr = data.subarray(1, endIdx).toString('ascii');
  if (!/^-?(0|[1-9]\d*)$/.test(numStr)) {
    throw new Error(`Invalid bencoded integer: "${numStr}"`);
  }

  return {
    value: parseInt(numStr, 10),
    rest: data.subarray(endIdx + 1),
  };
}

function decodeList(data: Buffer): DecodeResult {
  const result: any[] = [];
  let rest = data.subarray(1);

  while (rest.length > 0) {
    if (rest[0] === Delimiters.e) {
      return { value: result, rest: rest.subarray(1) };
    }

    const decoded = _decode(rest);
    result.push(decoded.value);
    rest = decoded.rest;
  }

  throw new Error('Invalid bencoded list: missing closing "e"');
}

function decodeObject(data: Buffer): DecodeResult {
  // No prototype, so a `__proto__` key is stored like any other.
  const result: Record<string, any> = Object.create(null);
  let rest = data.subarray(1);

  while (rest.length > 0) {
    if (rest[0] === Delimiters.e) {
      return { value: result, rest: rest.subarray(1) };
    }

    const firstByte = rest[0];
    if (firstByte === undefined || !encodesDigit(firstByte)) {
      throw new Error('Invalid bencoded dictionary: key must be a string');
    }

    const keyRes = decodeString(rest);
    const key = Buffer.isBuffer(keyRes.value)
      ? keyRes.value.toString('utf8')
      : keyRes.value;

    const valRes = _decode(keyRes.rest);
    result[key] = valRes.value;
    rest = valRes.rest;
  }

  throw new Error('Invalid bencoded dictionary: missing closing "e"');
}

function encodesDigit(x: number): boolean {
  return x >= 0x30 && x <= 0x39;
}

function _decode(data: Buffer): DecodeResult {
  if (data.length === 0) {
    throw new Error('Unexpected end of bencoded data');
  }

  const first = data[0];
  if (first === undefined) {
    throw new Error('Unexpected end of bencoded data');
  }

  if (first === Delimiters.i) {
    return decodeNumber(data);
  } else if (encodesDigit(first)) {
    return decodeString(data);
  } else if (first === Delimiters.l) {
    return decodeList(data);
  } else if (first === Delimiters.d) {
    return decodeObject(data);
  }

  throw new Error(`Invalid bencode delimiter: 0x${first.toString(16)}`);
}

/**
 * Decodes a complete Bencoded Buffer into JS primitives/Buffers/arrays/objects.
 */
export function decode(data: Buffer): any {
  const { value, rest } = _decode(data);
  if (rest && rest.length > 0) {
    throw new Error('Unexpected trailing data after bencoded value');
  }
  return value;
}

/**
 * Decodes the Bencoded value at the start of `data`, and returns it with the
 * bytes after it (as in `ut_metadata` messages).
 */
export function decodePrefix(data: Buffer): { value: unknown; rest: Buffer } {
  return _decode(data);
}

/**
 * Encodes a JS value (Buffer, string, number, array, or plain object) into Bencode.
 */
export function encode(data: any): Buffer {
  return _encode(data);
}

/**
 * Returns the exact bytes of `key`'s value in a Bencoded dictionary, or
 * `undefined` if it's missing. Use it where the original encoding matters:
 * decoding and re-encoding doesn't preserve unsorted keys, non-UTF-8 keys, or
 * integers above 2^53. As in `decode`, the last of several equal keys wins.
 */
export function rawDictValue(data: Buffer, key: string): Buffer | undefined {
  if (data[0] !== Delimiters.d) {
    throw new Error('Expected a bencoded dictionary');
  }
  let found: Buffer | undefined;
  let rest = data.subarray(1);
  while (rest.length > 0 && rest[0] !== Delimiters.e) {
    const { value: name, rest: value } = decodeString(rest);
    rest = _decode(value).rest;
    if (name.toString('utf8') === key) {
      found = value.subarray(0, value.length - rest.length);
    }
  }
  return found;
}

function formatLabel(label: string): string {
  return label ? ` for "${label}"` : '';
}

/**
 * Ensures a decoded Bencode value is a Buffer.
 */
export function asBuffer(value: unknown, label = ''): Buffer {
  if (!Buffer.isBuffer(value)) {
    throw new Error(`Expected Buffer${formatLabel(label)}`);
  }
  return value;
}

/**
 * Converts a decoded Bencode byte string (Buffer) or string into a UTF-8 string.
 */
export function asString(value: unknown, label = ''): string {
  if (typeof value === 'string') {
    return value;
  }
  if (Buffer.isBuffer(value)) {
    return value.toString('utf8');
  }
  throw new Error(`Expected Bencoded string${formatLabel(label)}`);
}

/**
 * Ensures a decoded Bencode value is a finite number.
 */
export function asNumber(value: unknown, label = ''): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new Error(`Expected number${formatLabel(label)}`);
  }
  return value;
}

/**
 * Ensures a decoded Bencode value is a dictionary (plain object).
 */
export function asDict(value: unknown, label = ''): BencodeDict {
  if (
    typeof value !== 'object' ||
    value === null ||
    Array.isArray(value) ||
    Buffer.isBuffer(value)
  ) {
    throw new Error(`Expected dictionary${formatLabel(label)}`);
  }
  return value as BencodeDict;
}

/**
 * Ensures a decoded Bencode value is a list (array).
 */
export function asList(value: unknown, label = ''): unknown[] {
  if (!Array.isArray(value)) {
    throw new Error(`Expected list${formatLabel(label)}`);
  }
  return value;
}
