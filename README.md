# Video Player (with Audio)

[![CI](https://github.com/yutabee/vscode-unmute-video/actions/workflows/ci.yml/badge.svg)](https://github.com/yutabee/vscode-unmute-video/actions/workflows/ci.yml)
[![Visual Studio Marketplace Version](https://vsmarketplacebadges.dev/version/yutabee.unmute-video.svg)](https://marketplace.visualstudio.com/items?itemName=yutabee.unmute-video)
[![Visual Studio Marketplace Downloads](https://vsmarketplacebadges.dev/downloads-short/yutabee.unmute-video.svg?label=marketplace%20downloads)](https://marketplace.visualstudio.com/items?itemName=yutabee.unmute-video)
[![Open VSX Version](https://img.shields.io/open-vsx/v/yutabee/unmute-video)](https://open-vsx.org/extension/yutabee/unmute-video)
[![Open VSX Downloads](https://img.shields.io/open-vsx/dt/yutabee/unmute-video?label=open%20vsx%20downloads)](https://open-vsx.org/extension/yutabee/unmute-video)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](https://github.com/yutabee/vscode-unmute-video/blob/main/LICENSE.md)

Play MP4 / MOV / M4V / WebM videos **with sound** directly inside VS Code — audio that actually plays, and stays in sync.

![Video Player (with Audio) playing a clip inside VS Code](https://raw.githubusercontent.com/yutabee/vscode-unmute-video/main/images/demo.gif)

## Features

- 🔊 Plays **MP4 / MOV / M4V / WebM with real sound** — not the silent preview the built-in editor gives you.
- 🪶 **WebM needs nothing installed** — it plays with native audio, so `.webm` works on a machine without ffmpeg.
- 🎯 **Audio stays in sync** with the video through continuous drift correction, even on long clips.
- 🚀 **Streams large files** over HTTP Range — the video is never loaded fully into memory.
- ⌨️ **Full keyboard controls**, adjustable playback speed (0.5×–2×), and picture-in-picture.
- 🔒 **Safe by default** in untrusted workspaces — stays muted until you trust the workspace.
- ♿ **Accessible** — keyboard navigation and screen-reader announcements.

## Supported formats

| Format | Audio | Needs ffmpeg |
| --- | --- | --- |
| `.mp4` / `.mov` / `.m4v` | ✅ extracted via ffmpeg | Yes |
| `.webm` | ✅ native | No |

Playback also depends on the video codec supported by your VS Code webview.
For an OpenCV `mp4v` MP4, choose **Convert and play** if the player cannot
display the video track. This uses FFmpeg with the `libx264` encoder in a
trusted workspace. The original file is preserved, and the converted copy
can be reused while the VS Code window stays open.

Where these usually come from: screen recordings and bug reports from Loom,
CleanShot or QuickTime (`.mp4` / `.mov`), and test videos from Playwright
(`.webm`, so no ffmpeg) or Cypress (`.mp4`).

## Requirements

Needs [`ffmpeg`](https://ffmpeg.org/) on your `PATH` for MP4/MOV/M4V audio; WebM needs nothing. Without FFmpeg, video tracks supported by the webview play silently. The player offers the install command for your platform. Reopen the video after configuring FFmpeg. If you updated `PATH`, restart VS Code so it picks up the change.

- VS Code `^1.90.0`
- `ffmpeg` (for `.mp4` / `.mov` / `.m4v` audio):
  - macOS: `brew install ffmpeg`
  - Ubuntu/Debian: `sudo apt install ffmpeg`
  - Windows: `winget install Gyan.FFmpeg`

## Install

- In VS Code, open the Extensions view and search for
  **Video Player (with Audio)**, or install it from the
  [VS Code Marketplace](https://marketplace.visualstudio.com/items?itemName=yutabee.unmute-video).
- Or use Quick Open and run `ext install yutabee.unmute-video`.
- For VSCodium, Cursor, and other [Open VSX](https://open-vsx.org/extension/yutabee/unmute-video) clients, install it from there.

## Usage

- Open any `.mp4` / `.mov` / `.m4v` / `.webm` file from the Explorer — it opens in the
  player automatically.
- Or run **"Open with Video Player (with Audio)"** from the Command Palette.

Controls: click the stage or use `space`/`k` to play-pause, `j`/`l` (or ←/→)
to seek by the configured step (±10s by default — change it with
`unmuteVideo.seekStep`), `m` to mute, the volume slider to adjust audio, `f` for
fullscreen, and `p` for picture-in-picture when the host supports it. The speed
button cycles 0.5×–2×. The action buttons copy the file path or open the file in
an external player.

## Default editor

The extension registers as the default editor for `.mp4`, `.mov`, `.m4v`, and
`.webm` files. To opt out for a file type or glob, map it back to the built-in editor in
`workbench.editorAssociations`:

```json
{
  "workbench.editorAssociations": {
    "*.mp4": "default",
    "*.mov": "default",
    "*.m4v": "default",
    "*.webm": "default"
  }
}
```

## How it works

VS Code's webview runs on the Electron/Chromium build that ships **without the
AAC codec** (patent licensing). So a normal `<video>` element shows the picture
but stays silent. This extension works around that:

1. The video stream is served from a tiny loopback HTTP server with HTTP Range
   support, so even large files play without being loaded into memory.
2. `ffmpeg` extracts the audio track to MP3 in the background.
3. The webview plays a **muted `<video>`** alongside a hidden `<audio>` element
   and keeps the two in sync (play/pause/seek/speed/volume).

## Limitations

- `ffmpeg` must be installed on the same machine as the extension host.
- In Remote-SSH, WSL, and Codespaces, the extension runs on the remote machine;
  `ffmpeg` and the video files need to be available there.
- Virtual and web workspaces are not supported because the player needs a real
  on-disk path.
- Without `ffmpeg`, video tracks supported by the webview play silently.
- `.webm` plays with native audio and does not need `ffmpeg`; `.mp4`, `.mov`,
  and `.m4v` need `ffmpeg` for sound.

## Security

Media is streamed from a loopback-only, token-gated HTTP server with a strict
Host-header check. The webview uses a tight CSP, and `ffmpeg` is invoked without
a shell. See [SECURITY.md](SECURITY.md) for the disclosure process and full
security model.

## Develop

```bash
npm install
npm run compile      # compiles host (-> out/) and webview (-> media/player.js)
npm test             # StreamServer / audio unit tests (node:test, no deps)
npm run package      # build a .vsix via @vscode/vsce
```

The codebase is all TypeScript. The extension host compiles via `tsconfig.json`
to `out/`; the webview is bundled by esbuild from `src/webview/main.ts` into a
single `media/player.js` IIFE (a generated, git-ignored artifact) and type-checked
via `tsconfig.webview.json` (DOM lib). `npm run watch` / `npm run watch:webview`
watch each side.

Press <kbd>F5</kbd> ("Run Extension") to launch an Extension Development Host.

### Layout

| Path | Role |
| --- | --- |
| `src/extension.ts` | activation: start the stream server, register the editor + command |
| `src/server/streamServer.ts` | loopback HTTP server, token-gated, HTTP Range streaming |
| `src/editor/playerEditorProvider.ts` | custom editor: webview wiring, video token, trust handling |
| `src/editor/audioExtractionController.ts` | per-editor audio-extraction lifecycle (ffmpeg → mp3 → stream token) |
| `src/media/audio.ts` | ffmpeg discovery + audio extraction (no `vscode` import) |
| `src/shared/protocol.ts` | host ↔ webview message types (type-only module), shared by both ends |
| `src/webview/` | in-webview player, bundled to `media/player.js`: `main.ts` (entry + wiring), `playerController.ts` (video/audio sync + drift), `seekbar.ts`, `dom.ts`, `status.ts`, `util.ts` (pure, unit-tested helpers) |
| `media/player.html` / `player.css` | webview markup + styles |

## Support

For private support requests, use the [contact form](https://support.yutabee.com/en/contact/vscode-unmute-video). For public bug reports and feature requests, open a [GitHub issue](https://github.com/yutabee/vscode-unmute-video/issues).

This extension is maintained in my own time — if it saves you some, you can [sponsor its upkeep](https://github.com/sponsors/yutabee). It is entirely optional and does not change how issues are handled.

## License

MIT
