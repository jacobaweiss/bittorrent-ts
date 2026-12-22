# bittorrent-ts

A minimal BitTorrent client for Node.js, written in TypeScript. Its only runtime dependency is [Chalk](https://github.com/chalk/chalk), for colors. It downloads single-file and multi-file torrents, from a `.torrent` file or a magnet link, finding peers through HTTP(S) and UDP trackers, the DHT, and peer exchange. It uploads to other peers while it downloads.

It parses the `.torrent` file and looks for peers. Then it downloads pieces from several peers at once, requesting 16 KiB blocks with up to 64 in flight per peer. Every piece is checked against its SHA-1 hash before being written to disk.

## Requirements

- Node.js 22 or newer (uses global `fetch`, `AbortSignal.any`, and `util.parseArgs`; developed and tested on Node 26)

## Install and build

```sh
npm install
npm run build
```

## Usage

```
bittorrent-ts <torrent-file>... [options]
bittorrent-ts '<magnet-link>'... [options]
bittorrent-ts <command> [arguments]
```

Run `bittorrent-ts` with nothing else to see your torrents: in a terminal it opens the [dashboard](#the-dashboard), a live view of what's downloading and what's done. Give it torrents and it downloads them here, until they're done or you press Ctrl+C. To have them download in the background instead, and carry on after you close the terminal, use `add` (see [Background downloads](#background-downloads)).

### Running the CLI

There are three ways to run it, all taking the same arguments:

```sh
# 1. Run the compiled build directly
node dist/cli.js <torrent-file> [options]

# 2. Install the `bittorrent-ts` command globally (from the repo root)
npm link
bittorrent-ts <torrent-file> [options]

# 3. Run from source without building (slower start-up, uses ts-node)
npm run dev -- <torrent-file> [options]
```

With `npm run dev`, put `--` before the CLI's own arguments so npm doesn't take them for itself. To remove the global command again, run `npm unlink -g bittorrent-ts`.

### Options

| Option | Default | Description |
|---|---|---|
| `<torrent-file>` | (required) | Path to a `.torrent` file (single-file or multi-file), or a [magnet link](#magnet-links). Give several to download them at once; see [Several torrents](#several-torrents). |
| `-o, --out <path>` | `./<torrent name>` | Where to save the download. See [Choosing where the file is saved](#choosing-where-the-file-is-saved). |
| `-p, --port <number>` | `6881` | TCP port to accept peers on and report to trackers, an integer from 0 to 65535, shared by every torrent. If it's taken, the next free one of the 10 after it is used. `0` picks any free port. See [Letting peers connect to you](#letting-peers-connect-to-you). |
| `--no-dht` | DHT on | Don't look for peers in the DHT. UDP trackers are still used. |
| `--no-udp` | UDP on | Send no UDP traffic at all: no DHT, no UDP trackers, and no port mapping. |
| `--no-port-mapping` | on | Don't ask the router to forward the port. See [Letting peers connect to you](#letting-peers-connect-to-you). |
| `--dht-bootstrap <host:port>` | well-known routers | DHT node to start from. Can be repeated. |
| `--no-keep` | kept | Delete the partial download when it's interrupted or fails, instead of keeping it to be resumed. |
| `--peer-timeout <seconds>` | `300` | Give up after this long with no connected peer. Until then the client keeps asking the trackers for peers and retrying peers that dropped. |
| `--upload-limit <KiB/s>` | no limit | Upload at most this much to all peers together. `0` turns uploading off. |
| `--seed` | off | Keep uploading after the download ends, until Ctrl+C. See [Uploading](#uploading). |
| `-v, --verbose` | off | Print details to stderr: what each tracker and the DHT returned, which client each peer runs, how many connections failed, corrupt pieces. `-vv` also lists every connection that failed, and why. |
| `--plain` | off | Print progress line by line in a terminal too, instead of the live dashboard. |
| `--no-color` | color on | Don't use color. Setting `NO_COLOR` does the same. Output that doesn't go to a terminal is never colored. |
| `-h, --help` | | Print usage and exit. |

Options can come before or after the torrent path, and long options also take `--name=value` (for example `--out=downloads/`).

### Magnet links

A magnet link (BEP 9) names a torrent by its info hash, without the file list or piece hashes. The client gets those from peers before the download starts:

```sh
bittorrent-ts 'magnet:?xt=urn:btih:<info hash>&dn=<name>&tr=<tracker>'
```

Put the link in quotes, because it contains `&`. The client reads the info hash (hex or base32), the trackers (`tr`), peers (`x.pe`), and the name (`dn`), which is shown only until the real one arrives. A link without trackers relies on the DHT.

What peers send is checked against the info hash. A peer that sends something else isn't asked again. If the metadata says the torrent is private, the client stops using the DHT and peer exchange from then on, and keeps only the peers the trackers gave it. It can't know this earlier, so use `--no-dht` if the link is for a private torrent.

### Several torrents

Pass several `.torrent` files or magnet links to download them all at once:

```sh
bittorrent-ts debian.torrent 'magnet:?xt=urn:btih:...' -o ~/Downloads/
```

- `--out` is then always a directory, and each torrent is saved inside it as described below.
- They all share one port, `--port`: a peer that connects says which torrent it wants, and gets that one. The router forwards that one port, and the DHT is searched for all of them through one node.
- `--upload-limit` is shared by all of them.
- In a terminal, the dashboard shows them all. Otherwise every line starts with the torrent's name in brackets, for example `[debian-13.8.0-amd64-netinst.iso] Done: saved ...`.
- If one torrent fails, the others go on. The exit code is then 1.
- Two torrents that would be saved to the same place are refused before anything is written. Give them different `--out` directories in separate runs.

### Choosing where the file is saved

The file name comes from the torrent's `name` field, reduced to a plain file name: any directory parts are stripped, so a torrent named `../../.bashrc` is saved as `.bashrc` in the target directory.

| `--out` value | Saved to |
|---|---|
| (not given) | `./<torrent name>` in the current directory |
| `downloads/` (ends with `/`) | `downloads/<torrent name>`, creating `downloads/` if needed |
| `downloads` (an existing directory) | `downloads/<torrent name>` |
| `image.iso` (anything else) | exactly `image.iso`, creating parent directories if needed |

While downloading, data goes to `<output>.part`. That file is renamed to the final name only after every piece has passed its SHA-1 check, so a file without the `.part` suffix is always complete. If a file already exists at the output path, it is overwritten when the download finishes.

#### Multi-file torrents

A multi-file torrent's `name` is a directory, and the files are saved inside it at the paths the torrent lists:

| `--out` value | Saved to |
|---|---|
| (not given) | `./<torrent name>/` |
| `downloads` or `downloads/` | `downloads/<torrent name>/`, creating `downloads/` if needed |

Files download into `<torrent name>.part/`, which is renamed to `<torrent name>/` once every piece has been verified. Unlike a single file, an existing download is never overwritten: if `<torrent name>` already exists and is anything but an empty directory, the client stops before downloading. Remove it or choose another `--out`.

If the final rename fails, the verified files are kept in `.part/` and the error says where they are.

File paths come from the `.torrent` file, so they are checked before anything is written. The client refuses a torrent with a path that is absolute, contains `..`, `.`, an empty part, a `/` or `\` inside a name, or control characters. It also refuses two files with the same path (ignoring case and Unicode normalization on macOS and Windows), and a path that is used both as a file and as a directory. On Windows it also refuses names that Windows treats specially: names with `:` or other reserved characters, names ending in `.` or a space, and device names such as `CON` or `NUL`. Empty files are created. Padding files (BEP 47) are not written.

### Resuming a download

If a download is interrupted or fails, even by a crash, what was downloaded stays in the `.part` file or directory. Run the same command again (with the same `--out`) to continue. The client first checks every piece in the `.part` against its hash, then downloads only the missing and damaged ones:

```
Resuming: 412 of 2800 pieces already downloaded
```

The torrent's info hash is stored with the partial download, in `<output>.part.bittorrent-ts-partial`, or in `.bittorrent-ts-partial` inside a `.part/` directory. It's removed when the download finishes. If a `.part` belongs to another torrent, or has no info hash, the client stops with an error and leaves it alone.

With `--no-keep`, the partial download is deleted when the client is interrupted or fails. That includes one it was continuing.

### Examples

```sh
# Download into the current directory
bittorrent-ts debian-13.8.0-amd64-netinst.iso.torrent

# Save into a downloads folder (created if missing)
bittorrent-ts debian-13.8.0-amd64-netinst.iso.torrent -o ~/Downloads/

# Save under a specific file name
bittorrent-ts debian-13.8.0-amd64-netinst.iso.torrent -o ~/isos/debian.iso

# Download from a magnet link (in quotes)
bittorrent-ts 'magnet:?xt=urn:btih:...&tr=...' -o ~/Downloads/

# Report a different port and show details
bittorrent-ts debian-13.8.0-amd64-netinst.iso.torrent -p 51413 -v

# Keep a log of a long download (progress prints a line every 5 s when not on a terminal)
bittorrent-ts debian-13.8.0-amd64-netinst.iso.torrent > download.log 2>&1
```

### What you'll see

#### In a terminal: the dashboard

In a terminal, the client shows a live dashboard of every torrent, redrawn twice a second at the bottom of the screen. Messages such as `Done: saved ...` and, with `-v`, log lines are printed above it and stay:

```
 bittorrent-ts  1 downloading · 1 seeding                     ↓ 1.9 MiB/s  ↑ 3.8 MiB/s

 ● debian-13.8.0-amd64-netinst.iso                            Downloading · 12 peers
   ↓ ━━━━━━━━━━━━━━──────────────── 46.9%  337.6 MiB / 720.0 MiB   1.9 MiB/s  ETA 3:21
   ↑ ━━──────────────────────────────  5.3%  38.1 MiB                 256.0 KiB/s

 ● ubuntu-25.10-desktop-amd64.iso                                  Seeding · 4 peers
   ↓ ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━ 100.0%  5.6 GiB / 5.6 GiB
   ↑ ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━ 125.0%  7.0 GiB                  3.6 MiB/s

 Port 6881 · DHT on · UDP on · Port mapping on · Upload limit none · Seed on · Keep partial on
```

- **Top:** how many torrents are in each state, and the total download and upload speed.
- **For each torrent:** its status and connected peers, then a download line (share downloaded, amount, speed, time left) and an upload line. The upload percentage is what this run has uploaded as a share of the torrent's size: 125% means one and a quarter copies have gone to other peers.
- **Bottom:** the options in effect, and the keys you can press.

| Key | Action |
|---|---|
| `↑` `↓` (or `k` `j`) | Select a torrent. |
| `Enter` (or `d`) | Show or hide details of the selected torrent: where it's saved, size and pieces, info hash, source, running time, and its last warning. |
| `x` | Stop the selected torrent only. Its partial download is kept, and the others go on. |
| `v` | Change how much is logged above the dashboard: nothing, details with failed peers summed up (like `-v`), or everything (like `-vv`). |
| `q` or `Ctrl+C` | Stop everything, as Ctrl+C does without the dashboard. |

Keys are read only when the input is a terminal. Pausing and adding torrents (`p`, `a`) are only in [`bittorrent-ts dashboard`](#the-dashboard), for torrents in your library: this dashboard runs just the torrents you gave it.

When the torrents don't fit, each gets a single line with the same numbers, and the ones that still don't fit are counted at the bottom. The dashboard follows the terminal's size when you resize it. When the client exits, the final state stays on screen.

Use `--plain` to get the line-by-line output described next in a terminal too.

#### Line by line

When the output is redirected, with `--plain`, or in a terminal that can't redraw (`TERM=dumb`), the CLI first prints the torrent details and how many peers the trackers returned, then a progress line, then a summary:

```
Torrent:   demo.iso
Size:      8.0 MiB (32 pieces of 256.0 KiB)
Saving to: /home/you/downloads/demo.iso
Tracker returned 3 peers
[#########...........]  46.9%  3.8 MiB / 8.0 MiB  1.9 MiB/s  ETA 0:02  2 peers
Done: saved /home/you/downloads/demo.iso (8.0 MiB) in 0:05, average 1.6 MiB/s
```

The progress line shows a bar, the percentage, bytes done out of the total, the current speed (averaged over the last 5 seconds), the estimated time left, and the number of connected peers.

- **In a terminal,** the line redraws in place every 500 ms.
- **When output is redirected** to a file or pipe, a new line is printed every 5 seconds, so logs stay readable.

While no peer is connected, the peer count is replaced by when the client will next ask the trackers for peers, for example `waiting for peers (next announce in 0:42)`.

### Which pieces come first

After the first 4 pieces, which are picked at random, the client requests the piece that the fewest connected peers have. That way a piece isn't lost when the only peer that has it leaves.

If a peer chokes the client or disconnects halfway through a piece, the blocks it sent are kept (up to 64 MiB in memory), and the next peer is asked only for the rest. If a piece put together from several peers fails its hash check, it's downloaded again from a single peer. Comparing the two copies then shows who sent the bad data.

### Uploading

While it downloads, the client shares the pieces it already has. Most clients prefer to send data to peers that send some back, so this also makes downloads faster. It uploads to at most 5 peers at once: the 4 that sent it the most in the last 10 seconds, and one more that changes every 30 seconds, so that new peers get a chance. The amount uploaded is shown at the end of the progress line and reported to the trackers.

By default, uploading stops when the download ends. With `--seed`, the client moves the files into place and goes on uploading until you press Ctrl+C, which then counts as success (exit code 0):

```
Done: saved /home/you/downloads/demo.iso (8.0 MiB) in 0:05, average 1.6 MiB/s
Seeding to other peers. Press Ctrl+C to stop.
Seeding: uploaded 3.2 MiB  512.0 KiB/s  2 peers
```

Other peers find you more easily if they can [connect to you](#letting-peers-connect-to-you). Here, `--seed` only works as part of a download: `bittorrent-ts <torrent>` can't seed files that were finished by an earlier run. Torrents added with `bittorrent-ts add --seed` can: the daemon goes on seeding them after a restart (see [Finished torrents](#finished-torrents)).

### How the client finds peers

Peers come from four places:

- **Trackers.** See below.
- **The DHT** (BEP 5), a network of peers that works without a tracker. The IPv4 and the IPv6 network (BEP 32) are both searched. The client answers no queries from others (BEP 43). If it accepts connections, it announces its port there after every search, and at least every 15 to 20 minutes, so that peers can find it. For a magnet link this starts only once the metadata shows that the torrent isn't private. It searches at the start, then again while fewer than 5 peers are connected, after 1, 2, 4, and then every 5 minutes. If every tracker is down, or the torrent has none, the DHT alone is enough. DHT nodes listed in the `.torrent` file are used too.
- **Peer exchange** (BEP 11). Connected peers tell the client about others, at most once a minute each.
- **Peers that connect to you.** See [Letting peers connect to you](#letting-peers-connect-to-you).

For a torrent marked private (BEP 27), the DHT and peer exchange are never used.

The client announces to **every** HTTP(S) and UDP (BEP 15) tracker in the torrent at once and merges their peer lists, including IPv6 peers. The download starts with the first peers that arrive, without waiting for slower trackers. After that:

- **Re-announces:** each tracker is asked again on the `interval` it asked for, and never more often than its `min interval` or every 30 seconds. Announces report how much has been downloaded and how much is left. The tracker hears `started` first, `completed` when the download finishes, and `stopped` if you interrupt it. The last announce is best effort and never delays exit by more than 1.5 seconds.
- **Short of peers:** when fewer than 5 peers are connected, the client announces early, as soon as the tracker allows. While it's still short, it keeps announcing early with a doubling gap (30 s, 60 s, 120 s, ...) up to the tracker's interval.
- **UDP trackers:** a request that gets no answer is sent again after about 2 and 6 seconds, and fails after 15. An IPv6 address is used only if the tracker has no working IPv4 one.
- **Reconnects:** a peer that drops the connection is tried again after 15 s, then 30 s, 60 s, ... up to 5 minutes. After 5 failures in a row it's dropped until a tracker lists it again. A peer that sends corrupt data is never retried.
- **Tracker failures** after the first announce are warnings (shown with `-v`). The tracker is retried after 30 s, then 60 s, 120 s, ... up to 5 minutes, and the download carries on with the peers it has.
- **Idle peers:** a peer that has nothing the client still needs, and hasn't been sent anything either, is disconnected after 60 seconds, which frees its slot. While seeding, peers that want something are kept. At most 30 peers are connected at once.
- **Giving up:** the download fails only after `--peer-timeout` (5 minutes by default) with no connected peer.

With `-v`, details go to stderr as they happen. Routine ones start with `info:`, real problems with `warning:`, for example:

```
info: Tracker http://tracker.example/announce returned 50 peers (48 new or retried)
info: 31 peer connections failed in the last 30 s (normal in a large swarm; -vv lists them)
warning: Piece 1204 from 198.51.100.4:6881 failed SHA-1 verification (1/3)
```

Peer failures are normal in a real swarm, so they're summed up every 30 seconds. Many peers are unreachable or slow, and the client moves their unfinished pieces to other peers. A peer that corrupts 3 pieces is disconnected and not used again.

#### Letting peers connect to you

The client listens on `--port` (6881 by default), one port for every torrent, in a foreground download and in the daemon alike. A peer that connects names the torrent it wants and is passed to it; one that asks for a torrent that isn't running (paused, queued, or unknown) is disconnected without an answer. If the port is in use, the next free one of the 10 after it is used, and with `-v` (or in the daemon's log) a warning says which; `bittorrent-ts daemon status` shows the port in use on its `Peer port` line, so you know what to forward. Many peers are behind a router that blocks incoming connections, and those can only send you data if they can connect to you.

If you're behind a router too, the client asks it to forward that one TCP port to your computer, however many torrents run, first with PCP or NAT-PMP, then with UPnP. With `-v` it says whether that worked. The router may pick a different port on its side, which is then the one reported to trackers and peers. The forwarding is asked for an hour at a time, renewed while the client runs, and removed when it exits. After a crash it ends by itself within the hour, except on routers that only allow permanent forwarding. Use `--no-port-mapping` to leave the router alone.

If the router doesn't support this or refuses, forward the port by hand in its settings (often called "port forwarding"). Either way, your firewall must allow the port. Without it, downloads still work through the peers you can connect to.

### Stopping a download

Press **Ctrl+C** (or send `SIGTERM`). The client closes all peer connections, keeps the partial download, and exits:

```
Received SIGINT, stopping (press Ctrl+C again to force)...
Download interrupted.
The partial download is kept in /home/you/downloads/demo.iso.part. Run the same command again to continue it.
```

See [Resuming a download](#resuming-a-download). Pressing Ctrl+C a second time exits immediately, without telling the trackers; the download can still be resumed.

### Exit codes

| Code | Meaning |
|---|---|
| `0` | Every download finished and every piece verified (with `--seed`, also after Ctrl+C ended the seeding). Torrents stopped one by one with `x` in the dashboard don't count as errors. |
| `1` | Error: invalid arguments, unreadable or invalid torrent, tracker failure, or every peer failed. With several torrents, any one failing. |
| `130` | Interrupted by Ctrl+C (`SIGINT`). |
| `143` | Terminated by `SIGTERM`. |

### Common errors

Errors are printed to stderr, prefixed with `Error:`.

| Message | What it means |
|---|---|
| `Missing <torrent-file> argument (or a magnet link)` | No torrent was given. Run with `--help` for usage. |
| `Invalid port "<value>": must be an integer from 0 to 65535` | The `--port` value isn't a valid port. |
| `"-out=<path>" was read as "-o ut=<path>"` | A long option was written with one dash. Use `--out=<path>` or `-o <path>` (likewise `--port`/`-p`). |
| `Could not load torrent file "<path>": file not found` | The path is wrong. You may also see `is a directory` or `permission denied`. |
| `Could not load torrent file "<path>": Unsafe file path ...` or `Conflicting file paths: ...` | A multi-file torrent lists a path that could write outside its directory, or two paths that would collide. Nothing is downloaded. See [Multi-file torrents](#multi-file-torrents). |
| `Could not load torrent file "<path>": BitTorrent v2 and hybrid torrents are not supported` | The torrent uses the v2 format (`meta version` 2), which this client can't read. |
| `Output path "<path>" already exists and is not a directory` or `Output directory "<path>" already exists and is not empty` | A multi-file torrent is saved only into a new or empty directory. Remove what's there or choose another `--out`. |
| `"<path>.part" already exists and was not created by this client` | Something has the name the client uses for its partial download, with no info hash beside it. It may be yours, or left by an older version of this client. Remove it or choose another `--out`. |
| `"<path>.part" is a partial download of another torrent` | Finish or remove that download first, or choose another `--out`. |
| `Download complete, but it could not be moved to "<path>" ...` | Every piece was verified, but the final rename failed (for example, something was created at the output path meanwhile). The files are kept in the `.part` path the message names. |
| `Invalid magnet link: ...` | The link has no usable info hash. If you forgot the quotes, the shell cut it off at the first `&`. |
| `Could not get the torrent's metadata from any peer ...` | No peer sent the metadata for a magnet link within `--peer-timeout`. The last few peer errors are listed. |
| `No HTTP(S) or UDP tracker found` | The torrent has no tracker, or only ones this client can't use (such as `wss://`), and the DHT is off or the torrent is private. |
| `No HTTP(S) tracker found (UDP is turned off)` | The torrent lists only UDP trackers, and you used `--no-udp`. |
| `All trackers failed: ...` | No tracker gave a usable answer. Each tracker's reason is listed underneath, such as `HTTP 503 Service Unavailable (after 3 attempts)`, a connection timeout, or the tracker's own `failure reason`. Temporary failures (HTTP 5xx or 429, timeouts, network errors) are retried twice, after 2 s and then 5 s, before the client gives up. A UDP tracker that times out isn't, since the request has already been sent three times. If it still fails, the tracker is probably overloaded or down; try again later. This is only fatal at once with `--no-dht` or a private torrent. |
| `No peers found (the DHT found none either). ...` | Neither the trackers nor the DHT gave a single peer within `--peer-timeout`. If `-v` shows `no DHT node answered`, your network may block UDP. |
| `Tracker returned no peers` | The tracker answered but knows no peers for this torrent, and the client can neither use the DHT nor accept connections. |
| `All peers disconnected with N of M pieces remaining (no peer connected for 5:00)` | No peer was connected for the whole `--peer-timeout`, even after re-announcing and retrying. The last few peer errors are listed; run with `-vv` to see them all, along with what each tracker returned. |

## Background downloads

`add` puts torrents in your library, and a background process (the daemon) downloads them. They carry on after you close the terminal, and after a restart of the daemon.

```sh
bittorrent-ts add ubuntu.torrent 'magnet:?xt=urn:btih:...'   # starts the daemon if needed
bittorrent-ts list            # what's in the library, and how it's going
bittorrent-ts show 1          # everything about torrent 1: files, trackers, totals
bittorrent-ts show --recheck 1   # check its files again, and download anything missing
bittorrent-ts pause 1         # stays paused until resumed, also after a restart
bittorrent-ts resume 1        # also tries a failed torrent again now
bittorrent-ts queue 4 top     # download torrent 4 next (see "The queue")
bittorrent-ts remove 1        # forget it; its files stay
bittorrent-ts remove 1 --delete-files   # forget it and delete what it downloaded (asks first)
```

A torrent is named by its number in `list`, or by the start of its info hash (at least 4 characters). `pause`, `resume` and `remove` take several, and `pause --all` and `resume --all` act on every torrent. `list --json` and `show --json` print JSON (for a running torrent, `show --json` also has its connected peers, how each tracker answered, how far along each file is, and which pieces it has), and `list` in a pipe prints one tab-separated line per torrent: number, info hash, state, bytes done, size, download and upload speed (bytes per second), name.

Files are saved into the current directory of `add`, or the one given with `-o`. `list` and `show` work while the daemon is stopped: they show the last known state. So do `pause` and `remove`. `add --paused` doesn't start the daemon either.

A failed torrent (no peers, tracker down) is tried again after 1, 5, 15, then every 30 minutes. One that can't succeed until you do something (disk full, permission denied, a file in the way) waits for `resume`.

### The queue

Only 3 torrents download at once, and 5 finished ones seed at once, so that the ones you care about finish first instead of all of them crawling. The rest are `Queued`, and start in the order of `list` when a slot frees up: when a download finishes, fails, or is paused or removed. `list` says what a queued torrent waits for, and `show` says where it is in line:

```
#  Done  Status        Size      Ratio  Name
1  100%  Done          1.2 GiB    0.00  debian.iso
2  45.0% Downloading   5.6 GiB    0.00  ubuntu.iso
3   0.0% Queued (1st)  700 MiB    0.00  fedora.iso

3 torrents · 1 done · 1 downloading · 1 queued
1 queued waits its turn to download (1 downloading, limit 1). To run more at once, set "maxActiveDownloads" in ~/.local/state/bittorrent-ts/config.json.
```

```sh
bittorrent-ts queue 3 top       # first in line (also: up, down, bottom)
bittorrent-ts resume --force 3  # start it now, whatever the limit, until you pause it
```

`queue` moves a torrent in the library's order, so its number in `list` changes with it. Nothing that's running is stopped to make room: a torrent moved to the top starts when the next slot frees up. A paused torrent that you resume joins the queue if every slot is taken, and keeps what it downloaded meanwhile.

A download with no peer for 10 minutes doesn't count toward the limit, so dead torrents don't hold up the rest: the next one starts. If peers turn up later it counts again, but nothing is stopped for it; it just takes a while longer before another torrent starts.

A finished torrent added with `--seed` needs a seeding slot. When every one is taken, it stops as it finishes, and seeds when one frees up.

To change the limits, set `maxActiveDownloads` and `maxActiveSeeds` in `config.json` in the state directory (see [the daemon](#the-daemon)); `0` means no limit. A running daemon notices the change within a few seconds, and applies it at once: queued torrents start if there's room, and if you lowered a limit, the last torrents in the list beyond it stop and wait in the queue again, keeping what they downloaded. `daemon status` shows the limits in use.

### Finished torrents

A torrent added with `--seed` goes on seeding when it's done, and again each time the daemon starts. Its files are read where they are, and written to only if a piece has to be downloaded again. When the daemon starts, it doesn't read the files at all if each one still has the size and modification time it had when the download finished. Otherwise it checks every piece first (shown as `Checking` with a percentage), reading at most 50 MiB/s for all torrents together, so that the disk stays usable.

`bittorrent-ts show --recheck <torrent>` checks a torrent's files again, even if they look unchanged. It returns at once, and the check goes on in the background. Pieces that turn out to be missing or damaged are downloaded again into the files where they are, and the log names the files. A paused torrent is only checked: it stays paused, and `resume` downloads what's missing.

If a finished torrent's files are gone altogether, it shows as `Files missing`, and nothing is downloaded or recreated, not even its folder. `bittorrent-ts resume <torrent>` downloads it all again.

`show --json` gives the piece map and how far along each file is for every torrent, also one that's paused or done: for one that isn't running, from what it had when it last stopped, without reading its files.

### The dashboard

`bittorrent-ts dashboard` (or `dash`, or plain `bittorrent-ts` once you have torrents) fills the terminal with a live view of every torrent in the library, updated as they change:

```
 bittorrent-ts 1.0.0   ↓ 1.9 MiB/s  ↑ 3.8 MiB/s   1 downloading · 1 seeding   up 2:14:05   Port 6881 · DHT on
 [All 2]  Downloading 1   Seeding 1   Paused 0   Done 0   Errors 0

 ❯ debian-13.8.0-amd64-netinst.iso                                       Downloading · 12 peers
   ↓ ━━━━━━━━━━━━━━──────────────── 46.9%  337.6 MiB / 720.0 MiB    1.9 MiB/s  ETA 3:21
   ↑ ━━────────────────────────────  5.3%  38.1 MiB                256.0 KiB/s  ratio 0.05

 ● ubuntu-25.10-desktop-amd64.iso                                             Seeding · 4 peers
   ↓ ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━ 100.0%  5.6 GiB / 5.6 GiB
   ↑ ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━ 125.0%  7.0 GiB                  3.6 MiB/s  ratio 1.25

 12:03 warning: debian-13.8.0-amd64-netinst.iso: Piece 812 failed its SHA-1 check
 ↑↓ select  enter open  p pause  a add  d remove  tab filter  s sort: added  / find  ? keys  q quit
```

At the top: total speeds, how many torrents are in each state, how long the daemon has been running, and its port and DHT setting. Under it, tabs that show only some of the torrents. Each torrent gets three lines while they fit, otherwise one line each, scrolled to keep the selected one in view. The line above the keys shows the selected torrent's error if it failed, otherwise the daemon's last warning.

| Key | Action |
|---|---|
| `↑` `↓` (or `k` `j`) | Select a torrent. `PgUp` `PgDn` move a page, `g` `G` (or `Home` `End`) go to the first or last. |
| `Tab` (or `1` to `6`) | Show all torrents, or only those downloading, seeding, paused, done, or failed. |
| `s` | Sort by when they were added, name, progress, download speed, upload speed, ratio, or time left. `S` reverses. |
| `/` | Find torrents by name as you type. `Enter` keeps the search, `Esc` clears it. |
| `Enter` (or `l`) | Open the selected torrent: see [one torrent](#one-torrent) below. |
| `?` | List every key. `↑` `↓` scroll the list when it doesn't fit. |
| `q`, `Esc` or `Ctrl+C` | Leave the dashboard. |

These act on the selected torrent, and work the same in the [torrent view](#one-torrent):

| Key | Action |
|---|---|
| `p` | Pause it, or resume it if it's paused or failed. What it has downloaded is kept, and it stays paused after a restart. |
| `P` / `R` | Pause every torrent / resume every torrent. |
| `a` | Add a torrent: see below. |
| `d` (or `Delete`) | Remove it from the library: see below. |
| `o` | Show where it's saved. `O` opens that folder in Finder, Explorer, or your desktop's file manager (`xdg-open`), when there's a display to show it on; over SSH it just shows the path. |
| `+` / `-` | Move it up / down the download queue. A daemon without a queue says so. |
| `F` | Start it now, whatever the queue. |

What happened shows on the line above the keys for a few seconds: `Paused #1 ubuntu.iso`, or what went wrong. The list itself changes when the daemon says so, a moment later.

**Adding.** `a` opens a dialog with three fields; `↑` `↓` move between them, `Enter` adds, and `Esc` cancels:

```
┌─ Add a torrent ────────────────────────────────────────────────────┐
│ Torrent file or magnet link                                        │
│ ❯  ~/Downloads/debian-13.8.0-amd64-netinst.iso.torrent             │
│                                                                    │
│ Save in                                                            │
│    ~/Downloads                                                     │
│                                                                    │
│   [ ] Keep seeding when it's done                                  │
│                                                                    │
│ enter add · tab complete · ↑↓ move · esc cancel                    │
└────────────────────────────────────────────────────────────────────┘
```

Type the path of a `.torrent` file, or paste a magnet link: a long link scrolls sideways in the field. `Tab` completes paths as a shell does (folders and `.torrent` files), and `~` means your home folder. A file dragged into the terminal works too, quoted or with its spaces escaped. Relative paths start where you opened the dashboard. The save folder starts as `downloadDir` from `config.json`, or that same folder; `Space` turns seeding on or off. In the text fields, `←` `→`, `Home` `End` (or `Ctrl+A` `Ctrl+E`) move, `Backspace` and `Delete` delete, `Ctrl+W` deletes a word, `Ctrl+U` everything before the cursor and `Ctrl+K` everything after it. A mistake (no such file, not a torrent, already in the library) shows in the dialog, which stays open so that you can fix it.

**Removing.** `d` asks first, with removing and keeping the files already chosen: `Enter` does that. Choose "Delete its files too", which shows how much it would delete and where, and you're asked once more: type `y` to delete them, any other key to go back. Only the files that torrent downloaded are deleted, as with `bittorrent-ts remove --delete-files`.

Leaving the dashboard never stops anything: the daemon goes on downloading and seeding, and the dashboard says so as it closes. Stop it with `bittorrent-ts daemon stop`. If the daemon stops while the dashboard is open, the dashboard keeps showing the last state, dimmed, with `Disconnected — reconnecting…`, and comes back by itself when the daemon does.

#### One torrent

`Enter` on a torrent opens everything about it, full screen, and updates it every second:

```
 debian-13.8.0-amd64-netinst.iso                                                     Downloading
 ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━──────────────────────────  46.9%  337.6 MiB of 720.0 MiB
 ↓ 1.9 MiB/s  ↑ 256.0 KiB/s  ETA 3:21  12/80 peers  ratio 0.05
  Overview   Files 1  [Peers 12]  Trackers 2   Pieces

   Address              Client              Flags   Has            ↓            ↑  From
 ❯ 203.0.113.7:51413    Transmission 4.0.6  D       100%   612.4 KiB/s            -  tracker
   [2001:db8::4]:6881   qBittorrent 4.6.5   DUI      87%   401.0 KiB/s   88.2 KiB/s  incoming
   198.51.100.23:6881   Deluge 2.1.1        dX       42%             -   30.5 KiB/s  PEX
```

The header stays on every tab:

- **Overview:** where it's saved, size and pieces, info hash, private or not, source, when it was added and completed, what this run and all runs downloaded and uploaded, ratio, bytes wasted on corrupt pieces, port, the torrent's comment, and its last error. Underneath, the download and upload speed of the last two minutes.
- **Files:** each file's size and how much of it is done. Long paths are shortened in the middle, and the selected file's full path shows below.
- **Peers:** the connected peers, fastest first. The flags are those other clients use: `D` downloading from it (`d`: we'd like to, but it's choking us), `U` uploading to it (`u`: it would like us to), `O` it has our rotating upload slot, `S` snubbed (it left a request unanswered), `I` it connected to us, `X` found through PEX, `H` through the DHT.
- **Trackers:** how each tracker last answered, and when it's asked again; then the DHT and PEX.
- **Pieces:** a map of the pieces, one cell for each, or for a group of them in a big torrent (`█` have, `▓▒` some of the group, `░` missing; pieces being downloaded are highlighted).

A paused or finished torrent has no peers, and its trackers aren't asked. How much of each file is done, and the piece map, show while the torrent runs (a finished one shows every piece). A magnet link shows only the overview until its metadata arrives. Below 40×12 the terminal is too small, and the dashboard says so until it's bigger.

| Key | Action |
|---|---|
| `Tab`, `Shift+Tab` (or `1` to `5`) | Switch tabs. The tab is kept for the next torrent you open. |
| `[` `]` | The previous or next torrent in the list, without going back. |
| `↑` `↓` (or `k` `j`), `PgUp` `PgDn`, `g` `G` | Select a file or a peer, or scroll. |
| `s` | Sort the files (by name, size or progress) or the peers (by download or upload speed, progress, address or client). |
| `c` | Check every piece on disk again. |
| `p` `P` `R` `a` `d` `o` `O` `+` `-` `F` | As in the list, for this torrent. Removing it goes back to the list. |
| `?` | List every key, and what the peer flags mean. |
| `Esc`, `q`, `h` or `Backspace` | Back to the list, with the same torrent selected. |

If the daemon isn't running, the dashboard asks whether to start it. `--start` starts it without asking, and `--no-start` refuses (exit code 3). Plain `bittorrent-ts` asks too, and prints the list instead if you say no. The dashboard needs a terminal: in a pipe, or with `TERM=dumb`, use `bittorrent-ts list`. The tab, sort, selected torrent and the tab of the torrent view are remembered for next time in `ui.json` in the state directory.

### The daemon

```sh
bittorrent-ts daemon start    # in the background; add and resume do this for you
bittorrent-ts daemon status   # running? since when, with which settings
bittorrent-ts daemon stop     # every torrent stops, and continues on the next start
bittorrent-ts daemon run      # in this terminal, printing what it does, until Ctrl+C
```

Its state lives in one directory: `~/Library/Application Support/bittorrent-ts` on macOS, `~/.local/state/bittorrent-ts` on Linux (or `$XDG_STATE_HOME`), `%LOCALAPPDATA%\bittorrent-ts` on Windows. Set `BITTORRENT_TS_HOME`, or pass `--home <dir>` to any command, to use another one; each directory has its own daemon and library. It holds:

- `library.json`: your torrents (with `library.json.bak`, the previous version)
- `torrents/`: a copy of each `.torrent`, so the original can be moved or deleted
- `resume/`: which pieces each torrent had when it last stopped
- `daemon.log`: what the daemon did, rotated at 5 MiB
- `config.json`: settings, if you want to change any (optional)
- `ui.json`: what the dashboard remembers between opens

`config.json` takes the same settings as the download options, for every torrent the daemon runs:

```json
{
  "port": 6881,
  "dht": true,
  "udp": true,
  "portMapping": true,
  "uploadLimit": 500,
  "peerTimeout": 300,
  "downloadDir": "/Users/me/Downloads",
  "dhtBootstrap": ["router.bittorrent.com:6881"],
  "maxActiveDownloads": 3,
  "maxActiveSeeds": 5
}
```

`maxActiveDownloads` and `maxActiveSeeds` (see [the queue](#the-queue)) take effect as soon as you save the file, and `downloadDir` with the next `add`. The other settings take effect when the daemon starts again (`bittorrent-ts daemon stop`, then `daemon start`); the log says so when it sees them change. `daemon start` and `daemon run` take `--port`, `--no-dht`, `--no-udp`, `--no-port-mapping`, `--upload-limit`, `--peer-timeout` and `--dht-bootstrap` to override it until the daemon stops. Every torrent accepts peers on the one `port`; with `0`, the daemon picks a free port when it starts and keeps it until it stops. `daemon status` shows it.

To start the daemon when you log in, have your system run `bittorrent-ts daemon run`: a launchd agent on macOS (`~/Library/LaunchAgents`, with `KeepAlive` off so `daemon stop` sticks), or a systemd user service on Linux. Run it with the same `BITTORRENT_TS_HOME`, if you set one.

Commands and the dashboard talk to the daemon over a Unix socket in the state directory (`control.sock`), readable only by you: one JSON object per line, starting with `hello`. Its methods are `status`, `list`, `get`, `add`, `pause`, `resume`, `forceStart`, `queue` (with `"move": "top"`, `"up"`, `"down"` or `"bottom"`), `recheck`, `remove`, `files`, `setLogLevel`, `subscribe` (topics `torrents`, `torrent` and `log`) and `shutdown`; the ones about one torrent take `{ "id": ... }`, a list number or the start of an info hash. `recheck` answers at once, and the check shows up as state `checking`. A queued torrent has state `queued`, and `queue` says what it waits for. The protocol is described in `src/control.ts` and `src/daemon.ts`.

Subcommands exit with 0 on success, 1 on failure, 2 for a mistake in the command (an unknown option, or a torrent that isn't in the library), and 3 when the daemon isn't running and `--no-start` said not to start it (also `daemon status` when it isn't running).

## Development

```sh
npm test            # unit, integration, and offline end-to-end tests
npm run typecheck
npm run dev -- <torrent-file>   # run from source via ts-node
```

`tests/e2e.test.ts` builds a real `.torrent` file, runs a mock HTTP tracker and several mock peers on `127.0.0.1`, and drives the CLI both in-process and as a child process. The peers include one that drops mid-transfer and one that announces its pieces late. Ctrl+C handling is covered too. The DHT tests use mock nodes on `127.0.0.1`. These tests need no network access.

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

- Every file in a torrent is downloaded; you can't choose a subset.
- BitTorrent v2 and hybrid torrents are rejected.
- For a magnet link, the client gets the metadata from peers but doesn't pass it on to others.
- `bittorrent-ts <torrent>` can't seed files finished by an earlier run; `add --seed` can.
- The client doesn't answer DHT queries from other nodes.
- The router is asked to forward the port for IPv4 only.
