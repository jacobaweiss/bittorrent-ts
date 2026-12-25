/** Small helpers for errors of unknown type, as `catch` gives them. */

/** The message of an error, or the thing thrown as text. */
export function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** The thrown thing as an `Error`. */
export function toError(err: unknown): Error {
  return err instanceof Error ? err : new Error(String(err));
}

/** The `code` of a Node system error (`ENOENT`, `EACCES`, ...), if it has one. */
export function errorCode(err: unknown): string | undefined {
  const code = (err as { code?: unknown } | null)?.code;
  return typeof code === 'string' ? code : undefined;
}

/** Why a file couldn't be read, in a few words a user understands. */
export function describeFileError(err: unknown): string {
  switch (errorCode(err)) {
    case 'ENOENT':
      return 'file not found';
    case 'EISDIR':
      return 'is a directory';
    case 'EACCES':
    case 'EPERM':
      return 'permission denied';
    default:
      return errorMessage(err);
  }
}

/**
 * What kind of failure an error is, for telling the user what to do about it
 * (`problemWords` in `wording.ts`) and for deciding whether to try again.
 */
export const FAILURE_CODES = [
  'disk-full',
  'no-permission',
  'folder-missing',
  'files-missing',
  'nobody-found',
  'name-taken',
  'same-place',
  'bad-torrent',
  'torrent-file',
  'bad-link',
] as const;
export type FailureCode = (typeof FAILURE_CODES)[number];

/** Failures that trying again won't fix: the user has to do something first. */
const NEEDS_USER: ReadonlySet<FailureCode> = new Set(['disk-full', 'no-permission', 'name-taken', 'same-place', 'bad-torrent', 'torrent-file', 'bad-link', 'files-missing']);

export function needsUser(code: FailureCode | undefined): boolean {
  return code !== undefined && NEEDS_USER.has(code);
}

/** An error whose kind is known where it's thrown. */
export class FailureError extends Error {
  constructor(
    readonly failure: FailureCode,
    message: string,
    options?: ErrorOptions,
  ) {
    super(message, options);
  }
}

/** Says what kind of failure `err` is, unless it says so itself. Returns `err`. */
export function asFailure<E extends Error>(err: E, failure: FailureCode): E {
  return failureCode(err) === undefined ? Object.assign(err, { failure }) : err;
}

const SYSTEM_FAILURES: Record<string, FailureCode> = {
  ENOSPC: 'disk-full',
  EACCES: 'no-permission',
  EPERM: 'no-permission',
  EROFS: 'no-permission',
  ENOENT: 'folder-missing',
};

/** The kind of failure `err` is, from the error itself, the system error it is, or the error that caused it. */
export function failureCode(err: unknown): FailureCode | undefined {
  // By its properties: `instanceof Error` misses errors made in another realm, such as Node's own under Jest.
  for (let e = err as { failure?: FailureCode; cause?: unknown } | null | undefined, depth = 0; typeof e === 'object' && e !== null && depth < 5; e = e.cause as typeof e, depth += 1) {
    const { failure } = e;
    if (failure !== undefined) return failure;
    const code = SYSTEM_FAILURES[errorCode(e) ?? ''];
    if (code !== undefined) return code;
  }
  return undefined;
}

/** Why a `.torrent` file can't be used. */
export function torrentFileError(file: string, err: unknown): FailureError {
  const code = errorCode(err);
  const failure = code === undefined ? 'bad-torrent' : 'torrent-file'; // can't be read, or isn't one
  return new FailureError(failure, `Could not load torrent file "${file}": ${describeFileError(err)}`);
}
