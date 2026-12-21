import { Announcer } from '../src/announcer';
import { PeerAddress, TrackerTorrent } from '../src/tracker';
import { compactPeers, MockTracker, MockTrackerOptions, startMockTracker } from './helpers/swarm';

const PEER_ID = Buffer.from('-BT0001-announcetest', 'ascii');
const A: PeerAddress = { ip: '10.0.0.1', port: 1001 };
const B: PeerAddress = { ip: '10.0.0.2', port: 1002 };

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe('Announcer', () => {
  const trackers: MockTracker[] = [];
  const announcers: Announcer[] = [];

  afterEach(async () => {
    await Promise.all(announcers.splice(0).map((a) => a.stop('stopped')));
    await Promise.all(trackers.splice(0).map((t) => t.close()));
  });

  async function tracker(peers: PeerAddress[], options: MockTrackerOptions = {}): Promise<MockTracker> {
    const t = await startMockTracker(peers, options);
    trackers.push(t);
    return t;
  }

  function torrent(announce: string, announceList?: string[][]): TrackerTorrent {
    return { announce, infoHash: Buffer.alloc(20, 7), length: 1000, ...(announceList && { announceList }) };
  }

  function make(t: TrackerTorrent, options: Partial<ConstructorParameters<typeof Announcer>[2]> = {}) {
    const announcer = new Announcer(t, PEER_ID, {
      stats: () => ({ downloaded: 0, left: 1000 }),
      firstRetryDelaysMs: [],
      minAnnounceGapMs: 50,
      failureBackoffMs: 50,
      ...options,
    });
    announcers.push(announcer);
    return announcer;
  }

  it('sends event=started first, then regular announces on the tracker interval with current stats', async () => {
    const t = await tracker([A], { interval: 1 });
    let downloaded = 0;
    const seen: PeerAddress[][] = [];
    const announcer = make(torrent(t.announceUrl), {
      stats: () => ({ downloaded, left: 1000 - downloaded }),
      onPeers: (peers) => seen.push(peers),
    });

    expect(await announcer.start()).toEqual([A]);
    downloaded = 400;
    await sleep(1150);

    expect(t.requests).toHaveLength(2);
    expect(t.requests[0]).toContain('&downloaded=0&left=1000&compact=1&numwant=50&event=started');
    expect(t.requests[1]).toContain('&downloaded=400&left=600&compact=1&numwant=50');
    expect(t.requests[1]).not.toContain('event=');
    expect(seen).toEqual([[A], [A]]);
  });

  it('says how each tracker is doing: not contacted, updating, working or failing', async () => {
    const good = await tracker([A, B], { respond: () => ({ interval: 600, complete: 5, incomplete: 2, peers: compactPeers([A, B]) }) });
    const bad = await tracker([], { failureReason: 'unregistered torrent' });
    const announcer = make(torrent(good.announceUrl, [[good.announceUrl], [bad.announceUrl]]));
    expect(announcer.snapshot().map((t) => [t.tier, t.status])).toEqual([
      [0, 'not-contacted'],
      [1, 'not-contacted'],
    ]);
    const started = announcer.start();
    expect(announcer.snapshot().map((t) => t.status)).toEqual(['updating', 'updating']);
    await started;
    const [working, failing] = announcer.snapshot();
    expect(working).toMatchObject({ url: good.announceUrl, status: 'working', peers: 2, seeders: 5, leechers: 2 });
    expect(Date.parse(working?.nextAnnounceAt ?? '') - Date.now()).toBeGreaterThan(590_000);
    expect(failing).toMatchObject({ url: bad.announceUrl, status: 'error', error: expect.stringMatching(/unregistered torrent/) });
    expect(failing?.nextAnnounceAt).toBeDefined();
    expect(failing?.lastAnnounceAt).toBeDefined();
  });

  it('honors min interval and echoes tracker id', async () => {
    const t = await tracker([], {
      respond: () => ({ interval: 1, 'min interval': 2, 'tracker id': 'T1', peers: Buffer.alloc(0) }),
    });
    const announcer = make(torrent(t.announceUrl));
    await announcer.start();
    const next = announcer.nextAnnounceAt() as number;
    expect(next - Date.now()).toBeGreaterThan(1800); // 2 s min interval beats the 1 s interval
    announcer.requestMorePeers(); // can't go earlier than min interval after the last announce was sent
    const moved = announcer.nextAnnounceAt() as number;
    expect(next - moved).toBeLessThan(100); // at most the time the request took
    expect(moved - Date.now()).toBeGreaterThan(1800);
    await announcer.stop('completed');
    expect(t.requests[1]).toContain('&event=completed&trackerid=T1');
  });

  it('announces early when asked, then keeps going with a growing gap while more peers are wanted', async () => {
    const t = await tracker([A], { interval: 1800 });
    let want = true;
    const announcer = make(torrent(t.announceUrl), { wantMorePeers: () => want });
    await announcer.start();
    // Wanting peers after start: the next announce is the 50 ms gap, not 30 minutes.
    await sleep(80);
    expect(t.requests).toHaveLength(2);
    // The gap doubles: the third comes about 100 ms after the second.
    await sleep(60);
    expect(t.requests).toHaveLength(2);
    await sleep(80);
    expect(t.requests).toHaveLength(3);
    // Once enough peers are connected, back to the regular interval.
    want = false;
    await sleep(250);
    const count = t.requests.length;
    await sleep(300);
    expect(t.requests).toHaveLength(count);
    expect((announcer.nextAnnounceAt() as number) - Date.now()).toBeGreaterThan(60_000);
  });

  it('moves the next announce up on requestMorePeers, but not before the minimum gap', async () => {
    const t = await tracker([A], { interval: 1800 });
    const announcer = make(torrent(t.announceUrl), { minAnnounceGapMs: 300 });
    await announcer.start();
    announcer.requestMorePeers();
    const next = announcer.nextAnnounceAt() as number;
    expect(next - Date.now()).toBeGreaterThan(200);
    expect(next - Date.now()).toBeLessThanOrEqual(300);
    await sleep(350);
    expect(t.requests).toHaveLength(2);
  });

  it('merges peers from every tracker on start and succeeds if any answers', async () => {
    const good = await tracker([A, B]);
    const other = await tracker([B]);
    const failing = await tracker([], { respond: () => ({ status: 500 }) });
    const logs: string[] = [];
    const announcer = make(torrent(good.announceUrl, [[other.announceUrl], [failing.announceUrl]]), {
      log: (m) => logs.push(m),
    });
    expect(await announcer.start()).toEqual([A, B]);
    expect(logs.some((m) => m.includes(failing.announceUrl) && m.includes('HTTP 500'))).toBe(true);
  });

  it("passes on each tracker's first peers without waiting for a slower tracker", async () => {
    const good = await tracker([A]);
    const hanging = await tracker([], { respond: () => 'hang' });
    let onPeers: (peers: PeerAddress[]) => void = () => undefined;
    const first = new Promise<PeerAddress[]>((resolve) => (onPeers = resolve));
    const announcer = make(torrent(hanging.announceUrl, [[good.announceUrl]]), { timeoutMs: 1000, onPeers });
    let startDone = false;
    const started = announcer.start().finally(() => (startDone = true));
    expect(await first).toEqual([A]);
    expect(startDone).toBe(false);
    expect(await started).toEqual([A]);
  });

  it('retries a temporary failure of the first announce by default', async () => {
    const t = await tracker([A], { respond: (_url, n) => (n === 0 ? { status: 503 } : undefined) });
    const announcer = new Announcer(torrent(t.announceUrl), PEER_ID, { stats: () => ({ downloaded: 0, left: 1000 }) });
    announcers.push(announcer);
    expect(await announcer.start()).toEqual([A]); // after the default 2 s delay
    expect(t.requests).toHaveLength(2);
  });

  it('throws with every error when all trackers fail the first announce, leaving no timers', async () => {
    const a = await tracker([], { respond: () => ({ status: 500 }) });
    const b = await tracker([], { failureReason: 'unregistered' });
    const announcer = make(torrent(a.announceUrl, [[b.announceUrl]]));
    await expect(announcer.start()).rejects.toThrow(/All trackers failed[\s\S]*HTTP 500[\s\S]*unregistered/);
    expect(announcer.nextAnnounceAt()).toBeUndefined();
  });

  it('keeps retrying after a failed first announce when asked to', async () => {
    const t = await tracker([A], { respond: (_url, n) => (n === 0 ? { status: 500 } : undefined) });
    const found: PeerAddress[] = [];
    const announcer = make(torrent(t.announceUrl), {
      keepTrying: true,
      failureBackoffMs: 20,
      onPeers: (peers) => found.push(...peers),
    });
    await expect(announcer.start()).rejects.toThrow(/All trackers failed/);
    await sleep(150);
    expect(found).toEqual([A]);
    expect(t.requests[1]).toContain('event=started');
  });

  it('keeps going after a mid-download failure, retrying with growing backoff', async () => {
    const t = await tracker([], {
      respond: (_url, n) => (n === 0 ? { interval: 1, 'min interval': 0, peers: Buffer.alloc(0) } : { status: 503 }),
    });
    const logs: string[] = [];
    const announcer = make(torrent(t.announceUrl), { log: (m) => logs.push(m), wantMorePeers: () => true });
    await announcer.start();
    await sleep(300); // 50 ms early gap, then failures retried after 50 ms and 100 ms
    expect(t.requests.length).toBeGreaterThanOrEqual(3);
    expect(t.requests.length).toBeLessThanOrEqual(4);
    expect(logs.filter((m) => /HTTP 503.*retrying in/.test(m)).length).toBeGreaterThanOrEqual(2);
  });

  it('retries a tracker that failed the first announce, and sends it event=started when it recovers', async () => {
    const good = await tracker([A]);
    const flaky = await tracker([B], { respond: (_url, n) => (n === 0 ? { status: 503 } : undefined) });
    const seen: PeerAddress[][] = [];
    const announcer = make(torrent(good.announceUrl, [[flaky.announceUrl]]), { onPeers: (p) => seen.push(p) });
    expect(await announcer.start()).toEqual([A]);
    await sleep(120);
    expect(flaky.requests[1]).toContain('&event=started');
    expect(seen).toEqual([[A], [B]]);
  });

  it('stop sends stopped only to trackers that heard started, and never waits longer than its timeout', async () => {
    const hanging = await tracker([A], { respond: (url) => (url.includes('event=stopped') ? 'hang' : undefined) });
    const failed = await tracker([], { respond: () => ({ status: 500 }) });
    const announcer = make(torrent(hanging.announceUrl, [[failed.announceUrl]]), { stopTimeoutMs: 200 });
    await announcer.start();
    const started = Date.now();
    await announcer.stop('stopped');
    expect(Date.now() - started).toBeLessThan(500);
    expect(hanging.requests.at(-1)).toContain('&event=stopped');
    expect(failed.requests.every((u) => !u.includes('event=stopped'))).toBe(true);
    expect(announcer.nextAnnounceAt()).toBeUndefined();
    await announcer.stop('stopped'); // idempotent
  });

  it('aborts the first announce promptly', async () => {
    const t = await tracker([], { respond: () => 'hang' });
    const announcer = make(torrent(t.announceUrl));
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 30);
    await expect(announcer.start(controller.signal)).rejects.toThrow(/aborted/);
    expect(announcer.nextAnnounceAt()).toBeUndefined();
  });

  it('rejects a torrent with no tracker it may use', () => {
    expect(() => make(torrent('wss://tracker.example'))).toThrow(/No HTTP\(S\) or UDP tracker/);
    expect(() => make(torrent('udp://tracker.example:1337'), { udp: false })).toThrow(/UDP is turned off/);
  });
});
