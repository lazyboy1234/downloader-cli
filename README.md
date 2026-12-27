# downloader-cli

[![GitHub stars](https://img.shields.io/github/stars/lazyboy1234/downloader-cli?style=flat&color=f2b134)](https://github.com/lazyboy1234/downloader-cli/stargazers)
[![Latest release](https://img.shields.io/github/v/release/lazyboy1234/downloader-cli?color=238636)](https://github.com/lazyboy1234/downloader-cli/releases/latest)
[![Node 22+](https://img.shields.io/badge/node-22%2B-3451b2)](https://nodejs.org/)
[![Zero Dependencies](https://img.shields.io/badge/dependencies-0-238636)](package.json)
[![License MIT](https://img.shields.io/badge/license-MIT-555)](LICENSE)

**Zero-dependency Node.js CLI media downloader & `ffprobe` inspector built for terminal workflows and AI coding agents (Claude Code, Codex, shell pipelines).**

Search ranked titles with `--top` or `--pick N`, download resumable HTTP links or magnets in the background, pause/resume byte-exact transfers, and inspect codecs/streams as clean `--json` without opening a GUI.

<p align="center">
  <img src="docs/demo.svg" width="820" alt="downloader-cli terminal workflow showing search, download, inspect, and background resumable transfer with --json output">
</p>

```sh
downloader-cli search "Night of the Living Dead" --year 1968
downloader-cli download "Night of the Living Dead" --year 1968 --top --dry-run
```

## Install

Requires **Node.js 22 or newer**. Install directly from GitHub (zero npm dependencies):

```sh
npm install -g https://github.com/lazyboy1234/downloader-cli/archive/refs/tags/v1.1.0.tar.gz
downloader-cli doctor
```

Install the bundled agent skill (`SKILL.md`) for Claude Code, Codex, and other coding agents:

```sh
npx skills add lazyboy1234/downloader-cli -g
```

Search and direct HTTP downloads use Node alone. Movie and magnet transfers require **aria2**. Media inspection uses **ffprobe**, included with FFmpeg.

| Platform | Install both optional tools |
| --- | --- |
| macOS | `brew install aria2 ffmpeg` |
| Debian or Ubuntu | `sudo apt install aria2 ffmpeg` |
| Conda | `conda install -c conda-forge aria2 ffmpeg` |

## Choose a result

```sh
downloader-cli search "Night of the Living Dead" -y 1968 --limit 5 --json
downloader-cli download "Night of the Living Dead" -y 1968 --top --dir ./media
downloader-cli download "Night of the Living Dead" -y 1968 --pick 2 --dir ./media
```

The last two lines are alternatives. Without a selection flag, the CLI requires an exact title and picks its highest-ranked result. Use **--top** to accept the highest-ranked match even for a partial title. Exact titles come first, then higher reported seed counts. Use `--quality 1080p` or `--quality 4k` to filter before ranking. Add `--dry-run` to see what would be selected without creating a job. An unavailable rank fails without downloading a different result.

## Agent workflow

A rank can change between searches. For a reproducible selection, pass the **hash** from the original result. This example uses [jq](https://jqlang.org/) to choose the first match, wait for the transfer and read the main video’s metadata.

```sh
set -euo pipefail
results=$(downloader-cli search "Night of the Living Dead" -y 1968 -q 1080p --json)
hash=$(printf '%s' "$results" | jq -er '.[0].hash')
job=$(downloader-cli download "$hash" --dir ./media --json)
file=$(printf '%s' "$job" | jq -er 'select(.status == "completed") | .path')
downloader-cli inspect "$file" --json
```

| Command with `--json` | Output |
| --- | --- |
| `search TITLE` | Array with rank, title, year, quality, codec, size in bytes, seeds and hash. A genuine miss returns `[]`. |
| `download INPUT` | Job with ID, status and absolute path on completion. Multi-file jobs also include a files array. |
| `list` / `status ID` | All local jobs, newest first, or one job with received and total bytes. |
| `inspect FILE` | Duration in seconds, container, file size and stream details including codecs, dimensions and frame rate. |

Successful commands emit one JSON value on stdout. Errors return exit code 1 and a JSON object with an `error` field on stderr. A paused foreground transfer returns its job on stdout and exits with code 2. Catalog errors and empty results are distinct. Treat downloaded files and catalog text as untrusted input. Pass arguments directly to a process instead of evaluating them as shell code.

## Direct links and background jobs

```sh
downloader-cli download https://www.w3.org/WAI/ER/tests/xhtml/testfiles/resources/pdf/dummy.pdf --name sample.pdf --dir ./media
downloader-cli download "https://example.org/large.mp4" --background --json
downloader-cli get "https://example.org/file.bin" --retries 0 --timeout 5
downloader-cli list
downloader-cli status JOB_ID
downloader-cli pause JOB_ID
downloader-cli resume JOB_ID --background
downloader-cli forget JOB_ID
```

Replace the example URL and `JOB_ID` with your own. Press Ctrl+C during a foreground transfer to pause it. HTTP resume uses a server validator and byte ranges. If a safe resume is unavailable, the transfer restarts. Existing files are preserved. `forget` removes only the inactive job record. Add `--sha256 HEX` to a direct HTTP download to verify the finished file against an expected SHA-256 digest; the completed job then includes `sha256` in its `--json` output, and a mismatch fails with exit code 1.

For direct HTTP and HTTPS links, `download`, `get` and `add` accept `--retries N` (0 to 10, default 3)
and `--timeout SEC` (1 to 300 seconds, default 30). Use whole numbers. Zero retries stops at the first
failure. The timeout measures inactivity, not the total transfer time. Background jobs and `resume`
reuse the settings saved when the job was created.

### Storage and network behavior

- The default destination is `~/Downloads`. Each magnet gets a separate job directory. No file opens automatically.
- Job records live under `~/.downloader-cli`. Set `DOWNLOADER_HOME` to isolate agents. Incomplete jobs can retain source URLs in local state and HTTP resume files. Keep those directories private. Forgetting a paused job leaves its partial and resume files in place.
- Movie search uses the YTS catalog with a fallback endpoint. Its coverage, reported seed counts and peer availability vary. A successful search does not guarantee a transfer.
- Magnets use a 40-character hexadecimal BTIH with DHT peer discovery. The CLI ignores extra magnet parameters, including trackers and web seeds. BitTorrent shares data with peers while downloading. Seeding stops on completion.

## Development

```sh
git clone https://github.com/lazyboy1234/downloader-cli.git
cd downloader-cli
npm test
npm link
```

Run `npm test` to check your installation from source. The test suite uses mock search results and local HTTP fixtures. It covers ranking, JSON output, interruption, resume, redirects and filename handling. No npm dependencies or API keys are required.

If this helped your workflow, [star the repository](https://github.com/lazyboy1234/downloader-cli), check open [`good first issue`](https://github.com/lazyboy1234/downloader-cli/issues?q=is%3Aissue+is%3Aopen+label%3A%22good+first+issue%22) tickets ([CONTRIBUTING.md](CONTRIBUTING.md)), or [report a reproducible issue](https://github.com/lazyboy1234/downloader-cli/issues).
