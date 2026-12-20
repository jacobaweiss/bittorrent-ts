/**
 * - `info`: routine events.
 * - `warning`: something went wrong that the user may want to know about.
 * - `peer-failure`: one peer that couldn't be reached or dropped out. There
 *   are hundreds of these in a large swarm, so they're best summed up.
 */
export type LogLevel = 'info' | 'warning' | 'peer-failure';

export type Log = (message: string, level: LogLevel) => void;
