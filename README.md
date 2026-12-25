# bittorrent-ts

A BitTorrent client for the terminal, written in TypeScript for Node.js. It downloads and seeds single-file and multi-file torrents, from `.torrent` files or magnet links. You can run a download in the foreground, or hand torrents to a background daemon and watch them in a full-screen dashboard.

<img width="1188" height="985" alt="torrent-details" src="https://github.com/user-attachments/assets/44c226b1-4161-40f3-b658-c260583745d5" />


Peers come from HTTP(S) and UDP trackers, the DHT, peer exchange, and incoming connections. It has no runtime dependencies.

- [Install](#install)
- [Your first download](#your-first-download)
- [Usage](#usage)
- [Architecture](#architecture)
- [Development](#development)
- [Limitations](#limitations)

## Install

You need Node.js 22 or newer.

```sh
npm install
npm run build
npm link        # makes the `bittorrent-ts` command available everywhere
```

Without `npm link`, use `node dist/cli.js` in place of `bittorrent-ts`. To run from source without building, use `npm run dev -- <arguments>`. To remove the global command, run `npm unlink -g bittorrent-ts`.

## Your first download

1. Run `bittorrent-ts`.
2. Paste a magnet link, or drag a `.torrent` file onto the window.
3. Press `Enter`. The file goes to your Downloads folder.

Press `q` to leave: the download continues in the background. Run `bittorrent-ts` again to see how it's going.

## Usage

There are two ways to download:

| | Command | When the terminal closes |
|---|---|---|
| **Foreground** | `bittorrent-ts <torrent>` | The download stops. Run the same command again to continue it. |
| **Background** | `bittorrent-ts add <torrent>` | The daemon carries on. |

A `<torrent>` here is the path of a `.torrent` file or a magnet link. Put magnet links in quotes, because they contain `&`.

Every command has its own help: `bittorrent-ts --help`, or `bittorrent-ts help <command>`.

### Download in the foreground

```sh
# Into the current directory
bittorrent-ts debian.torrent

# From a magnet link, into a folder (created if missing)
bittorrent-ts 'magnet:?xt=urn:btih:...' -o ~/Downloads/

# Several at once
bittorrent-ts debian.torrent ubuntu.torrent -o ~/Downloads/

# Keep uploading after the download ends, at 500 KiB/s at most
bittorrent-ts debian.torrent --seed --upload-limit 500
```

In a terminal you get a live view of each torrent. Press `↑` `↓` to select one, `Enter` for details, `x` to stop only that one, and `q` or Ctrl+C to stop everything. When the output is redirected, or with `--plain`, progress is printed line by line.

**Resuming.** Data is written to `<name>.part`, which gets its final name once every piece has been verified. If the download is interrupted, run the same command with the same `--out`: the client checks what's there and downloads only the rest.

#### Options

| Option | Default | Description |
|---|---|---|
| `-o, --out <path>` | `./<torrent name>` | Where to save. See [below](#where-files-are-saved). |
| `-p, --port <number>` | `6881` | TCP port for incoming peers. If it's taken, the next free one of the 10 after it is used; `0` picks any free port. |
| `--seed` | off | Keep uploading after the download ends, until Ctrl+C. |
| `--upload-limit <KiB/s>` | no limit | Limit for all torrents together. `0` turns uploading off. |
| `--peer-timeout <seconds>` | `300` | Give up after this long with no connected peer. |
| `--no-keep` | kept | Delete the partial download if it's interrupted or fails. |
| `--no-dht` | DHT on | Don't look for peers in the DHT. |
| `--no-udp` | UDP on | Send no UDP traffic: no DHT, UDP trackers, or port mapping. |
| `--no-port-mapping` | on | Don't ask the router to forward the port. |
| `--dht-bootstrap <host:port>` | well-known nodes | DHT node to start from. Can be repeated. |
| `-v`, `-vv` | off | Print details about trackers, peers and the DHT. `-vv` also lists every failed connection. |
| `--plain` | off | Print progress line by line instead of the live view. |
| `--no-color` | color on | Don't use color. Setting `NO_COLOR` does the same. |

#### Where files are saved

| `--out` | Single-file torrent | Multi-file torrent |
|---|---|---|
| (not given) | `./<name>` | `./<name>/` |
| `downloads/`, or an existing directory | `downloads/<name>` | `downloads/<name>/` |
| anything else, such as `image.iso` | exactly that path | a directory with that path, with `<name>/` inside it |

With several torrents, `--out` is always a directory. A finished single-file download **overwrites** a file of the same name. A multi-file download never does: it refuses to start if `<name>/` exists and isn't empty.

#### Exit codes

| Code | Meaning |
|---|---|
| `0` | Everything finished and was verified, or seeding was ended with Ctrl+C. |
| `1` | An error. With several torrents, at least one failed. |
| `130`, `143` | Interrupted by Ctrl+C (`SIGINT`), or by `SIGTERM`. |

The commands in the next section use `0` for success, `1` for failure, `2` for a mistake in the command, and `3` when the daemon isn't running and wasn't started.

### Download in the background

`add` puts a torrent in your library and starts the daemon if needed.

```sh
bittorrent-ts add debian.torrent -o ~/Downloads   # also: --seed, --paused
bittorrent-ts list                       # every torrent and how it's going
bittorrent-ts show 1                     # everything about torrent 1
bittorrent-ts show 1 --recheck           # check its files again, and repair them
bittorrent-ts pause 1                    # or --all
bittorrent-ts resume 1                   # or --all; also retries a failed torrent
bittorrent-ts remove 1                   # forget it, but keep its files
bittorrent-ts remove 1 --delete-files    # delete its files too (asks first)
```

Name a torrent by its number in `list`, or by the first 4 or more characters of its info hash. For scripts, `list` and `show` take `--json`.

**The queue.** By default 3 torrents download and 5 seed at once. The others wait, and start in the order of `list`:

```sh
bittorrent-ts queue 4 top          # next in line; also up, down, bottom
bittorrent-ts resume --force 4     # start now, whatever the limit
```

A download that has had no peer for 10 minutes doesn't count toward the limit, so dead torrents don't block the rest.

**Failures.** A torrent that fails because of the network is retried after 1, 5 and 15 minutes, then every 30. One that needs you, for example because the disk is full, waits for `resume`.

### The dashboard

Run `bittorrent-ts` on its own, or `bittorrent-ts dashboard`, to watch and control the library full screen. The daemon is started if needed. Paste a magnet link or drop a `.torrent` file anywhere to add it. Torrents added here are saved in your Downloads folder unless you choose another, or set `downloadDir`; `add` in the shell saves in the current directory.


```
 Downloads   1 downloading · 1 waiting · 1 finished · 1 needs attention      ↓ 2.0 MB/s  ↑ 268.4 KB/s

 ❯ ↓ debian-13.8.0-amd64-netinst.iso                                sharing 268.4 KB/s
     ━━━━━━━━━━━━━━────────────────   46%   about 3 minutes left · 2.0 MB/s

   … ubuntu-24.04.iso
     Waiting its turn, next in line

   ✓ mint.iso
     Finished · 3.0 GB

   ! big.iso
     Your disk is full.
     Free up some space, then press p to try again.
```

| Key | Action |
|---|---|
| `↑` `↓` | Select a torrent, or `Add another torrent` below the last one. |
| `Enter` / `Esc` | Open the torrent / go back. |
| `←` `→` | On a torrent's page: its summary, files, then the technical details (general, peers, trackers, pieces). `1` to `6` go straight to one. |
| `a` | Add a torrent. |
| `p` | Pause or resume. `P` pauses all and `R` resumes all, after asking. |
| `d` | Remove. Asks first, and keeps the files unless you choose otherwise. |
| `+` `-` `F` | Move up or down the queue, or start now. |
| `o` / `O` | Show where it's saved / open that folder. |
| `Tab`, `s`, `/` | Filter (with 5 or more torrents), sort, or find by name. |
| `,` | Settings: save folder, limits, and technical ones. |
| `?` | Help: the main keys, a few words explained, and the version and port in use. `→` lists every key. |
| `q` | Leave. The daemon keeps going. `Esc` only goes back. |

### The daemon and its settings

```sh
bittorrent-ts daemon status   # is it running, on which port, with which settings
bittorrent-ts daemon stop     # stop every torrent; they continue at the next start
bittorrent-ts daemon start
bittorrent-ts daemon run      # run it in this terminal, printing its log
```

The daemon doesn't start at login by itself. To have it do so, let launchd or systemd run `bittorrent-ts daemon run`.

Its library, log and settings are kept in one state directory:

| System | Directory |
|---|---|
| macOS | `~/Library/Application Support/bittorrent-ts` |
| Linux | `$XDG_STATE_HOME/bittorrent-ts`, or `~/.local/state/bittorrent-ts` |
| Windows | `%LOCALAPPDATA%\bittorrent-ts` |

Set `BITTORRENT_TS_HOME`, or pass `--home <dir>`, to use another one. The dashboard's settings (`,`) are saved in `config.json` there. You can also write it yourself. Every key is optional:

```json
{
  "downloadDir": "/Users/me/Downloads",
  "maxActiveDownloads": 3,
  "maxActiveSeeds": 5,
  "uploadLimit": 500,
  "port": 6881,
  "dht": true,
  "udp": true,
  "portMapping": true,
  "peerTimeout": 300,
  "dhtBootstrap": ["router.bittorrent.com:6881"]
}
```

The queue limits (`0` means no limit) apply within seconds, and `downloadDir` from the next `add`. The rest apply when the daemon restarts, which the settings offer to do.

### Troubleshooting

- **Slow, or few peers.** Peers behind a router can only reach you if your port is open. The client asks your router to forward it; `-v`, or `daemon.log` in the state directory, says whether that worked. If not, forward the TCP port by hand and allow it in your firewall. `daemon status` shows the port in use.
- **No peers at all.** Run with `-v`. `no DHT node answered` suggests that your network blocks UDP.
- **What exactly went wrong?** Messages say what happened and what to do. `bittorrent-ts show <number>`, the `Details:` line under an error in the shell, `list --json` and `daemon.log` have the original message.
- **`Something with the same name is already in its folder`.** Often a `.part` file that this client didn't create. Move it, or choose another `--out`.
- **`That magnet link isn't complete`.** In the shell, the link was probably not in quotes, so the shell cut it off at the first `&`.
- **Private torrents.** The DHT and peer exchange are never used for them. A magnet link only reveals that it's private once its metadata arrives, so add `--no-dht` if you know it is.

## Architecture

```
  bittorrent-ts <torrent>            list, add, pause, ...     dashboard
  cli.ts                             library-commands.ts       tui/
     │                                        │                  │
     │                                        └── control.ts ────┘
     │                                         (local socket, JSON lines)
     │                                                 │
     │                                             daemon.ts
     │                                         torrent-manager.ts ── library.ts
     │                                         (queue, retries)      (state on disk)
     └───────────────────────┬─────────────────────────┘
                             │
                         client.ts          one call per torrent
                             │
       ┌─────────────────────┼─────────────────────────┐
  finding peers         downloading                 shared by all torrents
  announcer.ts          downloader.ts               peer-network.ts
  tracker.ts            peer-session.ts, peer.ts      peer-listener.ts  (port)
  dht.ts                piece-queue.ts                port-mapper.ts    (router)
  peer-pool.ts          piece-writer.ts               dht.ts            (node)
  metadata.ts           uploader.ts
```

### One engine, two front ends

`client.ts` takes one torrent from start to finish: find peers, fetch a magnet link's metadata, download, verify, seed. It prints nothing. It reports what happens as events, and stops through an `AbortSignal`. The foreground command and the daemon both call it, so they download in exactly the same way, and tests can drive it without a terminal.

### A daemon behind a local socket

Background torrents belong to one long-running process. Commands and the dashboard are clients of it, talking over a Unix socket (a named pipe on Windows) with one JSON object per line. That's why closing the dashboard never affects a download, and why the socket needs no network port. On macOS and Linux only your user can open it.

A lock file in the state directory makes sure only one process writes the library. When the daemon isn't running, commands such as `pause` take that lock for a moment and change the library directly.

### Intent is saved, activity isn't

The library records what you asked for (`running` or `paused`), not what a torrent happens to be doing. On start, the daemon works out what to run from those wishes and the queue limits. Changes are saved before they're acted on, by writing a new file and renaming it over the old one, with the previous version kept as a backup. A crash therefore leaves a readable library.

The queue is simply the library's order. Moving a torrent up never stops one that's already running.

### One shared port, router mapping and DHT node

All torrents in a process share one `PeerNetwork`. An incoming peer names the torrent it wants in its handshake, and `PeerListener` passes the connection to it. So there's only one port to forward, and the port and what the DHT has learned outlast any single torrent. The upload limit is shared in the same way, through one rate limiter.

### Peer discovery is separate from downloading

Trackers, the DHT and peer exchange all put addresses into a torrent's `PeerPool`, which also decides when a dropped peer may be tried again. The downloader takes peers from the pool as its 30 connection slots free up, and doesn't care where they came from. One dead source doesn't matter while another works.

### Workers around a shared piece queue

Each connected peer has a `PeerSession`: a single loop that takes pieces from the shared `PieceWorkQueue`, requests their 16 KiB blocks, and waits for the next event. Everything runs on Node's event loop, without worker threads. Taking a piece is synchronous, so two sessions can't race for it.

- **Order:** a few random pieces first, to have something to share, then the rarest first.
- **Pipelining:** the number of outstanding requests grows with the peer's measured speed, from 8 to 64, so slow peers don't hoard pieces.
- **End game:** when nothing is left to hand out, idle peers fetch copies of pieces still in progress, so one slow peer can't hold up the finish.
- **Uploading:** the peers that send the most get the upload slots (tit for tat), and one extra slot rotates to give new peers a chance.

### Nothing from the network is trusted

- Every piece must match its SHA-1 hash before it's written to disk. If a piece put together from several peers is corrupt, it's fetched again from a single peer, and comparing the copies shows who sent the bad data.
- A magnet link's metadata is checked against its info hash.
- File paths in a torrent that could lead outside the download directory are refused, not cleaned up.

### Files are either partial or complete

`PieceWriter` puts pieces at their final offsets in a `.part` file or directory, in any order, and renames it only when everything is verified. A name without `.part` is thus always a complete download. The info hash is stored with the `.part`, so the client never resumes, overwrites or deletes one that isn't its own. On resume, the pieces on disk are hashed again rather than trusting a saved record. Only finished files skip that when the daemon starts, if their sizes and modification times haven't changed.

### Protocols implemented from scratch

Bencoding, the peer protocol, trackers, the DHT, and port mapping (PCP, NAT-PMP, UPnP) are all in `src/`, built on Node's standard library. That means more code to maintain, in exchange for a dependency-free client whose limits and error handling are its own.

## Development

```sh
npm test             # unit, integration and end-to-end tests
npm run typecheck
npm run dev -- <arguments>
```

The tests run offline: `tests/helpers/` has mock peers, trackers, DHT nodes and routers on `127.0.0.1`.

## Limitations

- Every file in a torrent is downloaded; you can't choose some of them.
- BitTorrent v2 and hybrid torrents are rejected.
- A foreground download can't seed files finished by an earlier run. `add --seed` can.
- The client doesn't answer DHT queries, or pass a magnet link's metadata on to other peers.
- The router is asked to forward the port for IPv4 only.
