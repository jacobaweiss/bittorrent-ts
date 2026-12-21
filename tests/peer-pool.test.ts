import { PeerPool } from '../src/peer-pool';
import { PeerAddress } from '../src/tracker';

const A = { ip: '10.0.0.1', port: 1 };
const B = { ip: '10.0.0.2', port: 2 };
const V6 = { ip: '2001:db8::1', port: 3 };

describe('PeerPool', () => {
  let now = 1_000_000;
  const pool = (options = {}) => new PeerPool({ now: () => now, reconnectBaseMs: 100, reconnectMaxMs: 1000, ...options });

  beforeEach(() => {
    now = 1_000_000;
  });

  it('remembers where it first heard of each peer, also when copied to another pool', () => {
    const p = pool();
    p.add([A], 'tracker');
    p.add([A, B], 'pex');
    expect([p.sourceOf(A), p.sourceOf(B), p.sourceOf(V6)]).toEqual(['tracker', 'pex', undefined]);
    p.ban(B);
    const copy = pool();
    expect(copy.addFrom(p)).toBe(1);
    expect([copy.sourceOf(A), copy.sourceOf(B)]).toEqual(['tracker', undefined]);
  });

  it('hands out new peers in order, de-duplicated by address', () => {
    const p = pool();
    expect(p.add([A, B, { ...A }, V6])).toBe(3);
    expect([p.take(), p.take(), p.take(), p.take()]).toEqual([A, B, V6, undefined]);
    expect(p.add([A])).toBe(0); // already known and connecting
  });

  it('retries failed peers with doubling backoff, capped, then gives up', () => {
    const p = pool({ maxFailures: 6 });
    p.add([A]);
    const delays: number[] = [];
    for (let i = 0; i < 5; i += 1) {
      p.take();
      p.release(A, 'failed');
      delays.push((p.nextRetryAt() as number) - now);
      expect(p.take()).toBeUndefined(); // not before the backoff expires
      now = p.nextRetryAt() as number;
    }
    expect(delays).toEqual([100, 200, 400, 800, 1000]);
    p.take();
    p.release(A, 'failed');
    expect(p.stateOf(A)).toBe('gave-up');
    expect(p.hasRetryable()).toBe(false);
  });

  it('resets the failure count after a productive connection', () => {
    const p = pool({ maxFailures: 2 });
    p.add([A]);
    p.take();
    p.release(A, 'failed');
    now += 100;
    p.take();
    p.release(A, 'productive');
    expect((p.nextRetryAt() as number) - now).toBe(100);
    now += 100;
    p.take();
    p.release(A, 'failed');
    expect(p.stateOf(A)).toBe('backoff'); // 1 failure in a row, not 2
  });

  it('gives a given-up peer another chance when a tracker lists it again', () => {
    const p = pool({ maxFailures: 1 });
    const changes: number[] = [];
    p.onChange(() => changes.push(p.size));
    p.add([A]);
    p.take();
    p.release(A, 'failed');
    expect(p.stateOf(A)).toBe('gave-up');
    expect(p.add([A])).toBe(1);
    expect(p.take()).toEqual(A);
    expect(changes).toEqual([1, 1]);
  });

  it('never retries a banned peer, even if listed again', () => {
    const p = pool();
    p.add([A]);
    p.take();
    p.release(A, 'banned');
    expect(p.add([A])).toBe(0);
    expect(p.take()).toBeUndefined();
    expect(p.hasRetryable()).toBe(false);
  });

  it('prefers never-tried peers over ones whose backoff has expired', () => {
    const p = pool();
    p.add([A]);
    p.take();
    p.release(A, 'failed');
    now += 500;
    p.add([B]);
    expect(p.take()).toEqual(B);
    expect(p.take()).toEqual(A);
  });

  it('refuses addresses the accept option rejects', () => {
    const pool = new PeerPool({ accept: (p) => p.port !== 1 });
    expect(pool.add([{ ip: '1.1.1.1', port: 1 }, { ip: '1.1.1.1', port: 2 }])).toBe(1);
    expect(pool.size).toBe(1);
  });

  it('stays within its maximum size, making room only by forgetting peers it gave up on', () => {
    const at = (port: number) => ({ ip: '1.1.1.1', port });
    const pool = new PeerPool({ maxSize: 2, maxFailures: 1 });
    expect(pool.add([at(1), at(2), at(3)])).toBe(2);
    pool.release(pool.take() as PeerAddress, 'failed'); // gives up on port 1
    expect(pool.add([at(4), at(5)])).toBe(1);
    expect(pool.size).toBe(2);
    expect(pool.stateOf(at(1))).toBeUndefined();
    expect(pool.stateOf(at(4))).toBe('new');
  });

  it('remembers the IP addresses of banned peers', () => {
    const pool = new PeerPool();
    pool.add([{ ip: '1.1.1.1', port: 1 }]);
    pool.release(pool.take() as PeerAddress, 'banned');
    expect(pool.isBannedIp('1.1.1.1')).toBe(true);
    expect(pool.isBannedIp('1.1.1.2')).toBe(false);
  });
});
