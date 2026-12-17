# bittorrent-ts

A minimal BitTorrent client for Node.js, written in TypeScript with no runtime dependencies. It downloads **single-file** torrents from **HTTP(S) trackers**.

It parses the `.torrent` file and asks the tracker for peers. Then it downloads pieces from several peers at once, requesting 16 KiB blocks with up to 5 in flight per peer. Every piece is checked against its SHA-1 hash before being written to disk.

## Requirements

- Node.js 22 or newer (uses global `fetch`, `AbortSignal.any`, and `util.parseArgs`; developed and tested on Node 26)

## Install and build

```sh
npm install
npm run build
```

## Usage

```sh
node dist/cli.js <torrent-file> [options]
# or, after `npm link`:
bittorrent-ts <torrent-file> [options]
```

| Option | Description |
|---|---|
| `-o, --out <path>` | Output file, or an existing directory to save into (default: `./<torrent name>`) |
| `-p, --port <number>` | Port reported to the tracker (default: `6881`) |
| `-v, --verbose` | Print peer warnings (connection failures, timeouts, hash mismatches) |
| `-h, --help` | Show usage |

While downloading, the CLI shows a progress line with the percentage, bytes done, speed, ETA, and the number of connected peers. The data is written to `<output>.part`, which is renamed to the final name once every piece is verified.

Press **Ctrl+C** to stop. The client closes its connections, deletes the partial file, and exits with code `130` (`143` for `SIGTERM`). Press Ctrl+C a second time to force an immediate exit.

Exit codes: `0` success, `1` error (bad arguments, unreadable torrent, tracker failure, all peers failed), `130`/`143` interrupted.

## Development

```sh
npm test            # unit, integration, and offline end-to-end tests
npm run typecheck
npm run dev -- <torrent-file>   # run from source via ts-node
```

`tests/e2e.test.ts` builds a real `.torrent` file, runs a mock HTTP tracker and several mock peers on `127.0.0.1`, and drives the CLI both in-process and as a child process. The peers include one that drops mid-transfer and one that announces its pieces late. Ctrl+C handling is covered too. These tests need no network access.

## Manual smoke test against a real swarm

This checks the client against real peers using a Debian netinst image, which is legal to download, well seeded, and about 700 MB. Debian's torrents are single-file and use an HTTP tracker (`http://bttracker.debian.org:6969/announce`), which this client supports.

1. Build the client:

   ```sh
   npm run build
   ```

2. Download the current netinst `.torrent` and Debian's checksum list:

   ```sh
   mkdir -p ~/bt-smoke && cd ~/bt-smoke
   BASE=https://cdimage.debian.org/debian-cd/current/amd64
   TORRENT=$(curl -s "$BASE/bt-cd/" | grep -o 'debian-[0-9.]*-amd64-netinst\.iso\.torrent' | head -1)
   curl -O "$BASE/bt-cd/$TORRENT"
   curl -O "$BASE/iso-cd/SHA256SUMS"
   ```

   You can also open <https://cdimage.debian.org/debian-cd/current/amd64/bt-cd/> in a browser and download the `*-netinst.iso.torrent` file by hand.

3. Run the client:

   ```sh
   node /path/to/bittorrent-ts/dist/cli.js "$TORRENT" -v
   ```

4. Verify the ISO against Debian's official checksum:

   ```sh
   shasum -a 256 --ignore-missing -c SHA256SUMS
   # expected: debian-<version>-amd64-netinst.iso: OK
   ```

For extra assurance you can also check the signature on `SHA256SUMS`, as described in [Debian's verification guide](https://www.debian.org/CD/verify).

## Limitations

- Single-file torrents only (multi-file torrents are rejected with a clear error).
- HTTP(S) trackers only. UDP trackers, DHT, and magnet links aren't supported. If `announce` is a UDP tracker, the client uses an HTTP(S) tracker from `announce-list` when there is one.
- Download only: the client never uploads to peers.
- No resuming. An interrupted download starts over.
- The tracker is contacted once. If every returned peer fails, the download stops instead of asking the tracker again.
- An unchoked peer that has nothing we still need keeps its connection slot. No keep-alives are sent, so idle peers may disconnect.
