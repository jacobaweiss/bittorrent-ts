import { findGateway } from './gateway';
import { Log } from './log';
import { mapWithNatPmp, PortMapping } from './nat-pmp';
import { mapWithUpnp } from './upnp';

/** Ask for an hour at a time: if we crash, the router closes the port by itself. */
export const DEFAULT_MAPPING_LIFETIME_S = 3_600;
/** Renew no more often than this, whatever lifetime the router gives. */
const DEFAULT_MIN_RENEW_MS = 60_000;
/** After a mapping is lost, try again this often. */
const RETRY_MS = 5 * 60_000;
/** Removing the mapping must never hold up exit for longer than this. */
export const DEFAULT_UNMAP_TIMEOUT_MS = 1_500;

export interface PortMapperOptions {
  /** The local TCP port. The same number is asked for on the router. */
  port: number;
  log?: Log;
  /** Called when the port on the router's side is known, and when it changes. */
  onMapped?: (externalPort: number) => void;
  /** The router to ask with PCP and NAT-PMP. Default: the default gateway. `false` skips them. */
  gateway?: { host: string; port?: number } | false;
  natPmpRetryMs?: readonly number[];
  /** Where to send the UPnP search. Default: multicast. `false` skips UPnP. */
  ssdp?: { host: string; port: number } | false;
  ssdpSearchMs?: number;
  minRenewMs?: number;
  stopTimeoutMs?: number;
}

/**
 * Keeps a TCP port forwarded on the router, if the router allows it: tries
 * PCP and NAT-PMP, then UPnP. Everything here is best effort, so failures are
 * only logged.
 */
export class PortMapper {
  private mapping: PortMapping | undefined;
  private timer: NodeJS.Timeout | undefined;
  private running: Promise<void> | undefined;
  private stopping: Promise<void> | undefined;
  /** Ends whatever can be cut short without leaving a port open. */
  private readonly controller = new AbortController();
  /** Ends everything else. */
  private readonly deadline = new AbortController();

  constructor(private readonly options: PortMapperOptions) {}

  /** Starts in the background. */
  start(): void {
    this.running = this.run();
  }

  /** Stops renewing and removes the mapping. Never throws, and never takes longer than `stopTimeoutMs`. */
  stop(): Promise<void> {
    this.stopping ??= this.shutDown();
    return this.stopping;
  }

  private async shutDown(): Promise<void> {
    clearTimeout(this.timer);
    this.controller.abort();
    const timer = setTimeout(() => this.deadline.abort(), this.options.stopTimeoutMs ?? DEFAULT_UNMAP_TIMEOUT_MS);
    try {
      await this.running;
      await this.mapping?.remove(this.deadline.signal);
    } catch {
      // It ends by itself, unless the router allows only permanent ones.
    } finally {
      clearTimeout(timer);
    }
  }

  private async run(): Promise<void> {
    const { log } = this.options;
    const previous = this.mapping;
    try {
      const mapping = previous
        ? await previous.renew(this.deadline.signal).catch(() => this.map())
        : await this.map();
      this.mapping = mapping;
      if (mapping.externalPort !== previous?.externalPort) {
        log?.(`The router forwards port ${mapping.externalPort} to this computer (${mapping.method})`, 'info');
        this.options.onMapped?.(mapping.externalPort);
      }
      const lifetimeMs = (mapping.lifetimeSeconds || DEFAULT_MAPPING_LIFETIME_S) * 1000;
      this.schedule(Math.max(Math.min(lifetimeMs / 2, DEFAULT_MAPPING_LIFETIME_S * 1000), this.options.minRenewMs ?? DEFAULT_MIN_RENEW_MS));
    } catch (err) {
      if (this.controller.signal.aborted) {
        return;
      }
      log?.(`Could not open port ${this.options.port} on the router: ${err instanceof Error ? err.message : String(err)}`, 'info');
      if (previous) {
        this.schedule(RETRY_MS); // this router did it before
      }
    }
  }

  private schedule(delayMs: number): void {
    if (!this.controller.signal.aborted) {
      this.timer = setTimeout(() => this.start(), delayMs);
    }
  }

  private async map(): Promise<PortMapping> {
    const { port, gateway, natPmpRetryMs, ssdp, ssdpSearchMs } = this.options;
    const { signal } = this.controller;
    const wanted = {
      internalPort: port,
      externalPort: this.mapping?.externalPort ?? port,
      lifetimeSeconds: DEFAULT_MAPPING_LIFETIME_S,
      signal,
    };
    const errors: string[] = [];
    if (gateway !== false) {
      const found = gateway ? undefined : await findGateway(signal);
      const router: { host: string; port?: number } | undefined = gateway ?? (found === undefined ? undefined : { host: found });
      signal.throwIfAborted();
      if (router) {
        try {
          return await mapWithNatPmp({
            ...wanted,
            gateway: router.host,
            ...(router.port !== undefined && { gatewayPort: router.port }),
            ...(natPmpRetryMs !== undefined && { retryMs: natPmpRetryMs }),
          });
        } catch (err) {
          signal.throwIfAborted();
          errors.push(err instanceof Error ? err.message : String(err));
        }
      }
    }
    if (ssdp !== false) {
      try {
        return await mapWithUpnp({
          ...wanted,
          mapSignal: this.deadline.signal,
          ...(ssdp !== undefined && { ssdp }),
          ...(ssdpSearchMs !== undefined && { searchMs: ssdpSearchMs }),
        });
      } catch (err) {
        signal.throwIfAborted();
        errors.push(err instanceof Error ? err.message : String(err));
      }
    }
    throw new Error(errors.join('; ') || 'no router found');
  }
}
