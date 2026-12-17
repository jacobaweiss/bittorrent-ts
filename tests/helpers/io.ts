import { CliIO } from '../../src/cli';

/** In-memory stdout/stderr for running `main()`. */
export function captureIO(isTTY = false): CliIO & { out: () => string; err: () => string } {
  let out = '';
  let err = '';
  return {
    stdout: { isTTY, write: (s: string) => ((out += s), true) } as unknown as CliIO['stdout'],
    stderr: { write: (s: string) => ((err += s), true) } as unknown as CliIO['stderr'],
    out: () => out,
    err: () => err,
  };
}
