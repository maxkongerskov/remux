# Remux

**New container. Same bits.**

A macOS app that changes the wrapper around a video or audio file without re-encoding. It stream-copies with FFmpeg (`-c copy`), so quality and duration stay identical and large files stay on disk.

[Download Remux 1.0.0 for Apple Silicon](https://github.com/maxkongerskov/remux/releases/latest) · notarized Developer ID

<p>
  <img src="docs/screenshot-video.jpg" alt="Remux with video containers" width="720" />
</p>
<p>
  <img src="docs/screenshot-audio.jpg" alt="Remux with audio containers" width="720" />
</p>

## What it does

- Reads almost anything FFmpeg can demux: MP4, MKV, MOV, WebM, AVI, TS, FLV, MPG, MXF, and the usual audio files.
- Writes a new container: MP4, MKV, MOV, WebM, AVI, MPEG-TS, plus audio-only M4A, AAC, MP3, FLAC, WAV, AIFF, Ogg, Opus, CAF, AC-3, DTS, and more.
- Batch queues. Mix video and audio. Drop files or a folder.
- Per-file stream chips so you can drop tracks.
- Blocks combinations that would need a re-encode (FLAC → MP3, H.264 → WebM, …).
- Optionally restamps **text** subtitles for MP4 / MOV / WebM. Video and audio stay bit-exact.

## Requirements

- macOS 12+ (Apple Silicon build in the DMG)
- [FFmpeg](https://ffmpeg.org) on the machine. Remux does not ship FFmpeg.

```bash
brew install ffmpeg
```

## Install

Open `Remux_1.0.0.dmg` and drag Remux into Applications.

Or from this repo:

```bash
open Remux_1.0.0.dmg
```

## Build from source

Needs [Rust](https://rustup.rs), [Tauri CLI](https://v2.tauri.app/start/prerequisites/), and FFmpeg.

```bash
cd remux
npm run app          # dev
npm run app:build    # Remux.app + DMG
```

There is also a local browser mode if you have Node:

```bash
npm start            # http://127.0.0.1:4781
npm test
```

## License

MIT. FFmpeg is a separate project with its own licenses. Remux only calls the `ffmpeg` / `ffprobe` binaries already installed on your system.
