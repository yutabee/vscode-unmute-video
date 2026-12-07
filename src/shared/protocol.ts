/**
 * Message protocol shared by the extension host (playerEditorProvider) and the
 * webview controller (webview/*) — the single source of truth for the
 * postMessage boundary.
 *
 * The webview bundle is produced by esbuild, so both ends can `import type`
 * these definitions as a normal module. Being type-only, this module emits no
 * runtime JavaScript (esbuild drops it from the bundle; tsc emits an empty
 * `out/shared/protocol.js` on the host side).
 */

import type { FfmpegInstallHint } from './ffmpegInstall';
import type { Preferences } from './preferences';

/** Messages the extension host sends to the webview. */
export type HostToWebview =
    | {
        type: 'init';
        name: string;
        audioPending: boolean;
        ffmpegMissing: boolean;
        /**
         * How to install ffmpeg on this machine, or null when we have no
         * command for the platform. Only meaningful while `ffmpegMissing`.
         */
        ffmpegInstall: FfmpegInstallHint | null;
        nativeAudio: boolean;
        resumeTime: number;
        preferences: Preferences;
        seekStep: number;
    }
    | { type: 'videoSrc'; url: string; nativeAudio: boolean; fallback?: 'original' | 'converted'; autoplay?: boolean }
    | {
        type: 'videoFallback';
        state: 'offered' | 'converting' | 'failed';
        message: string;
        action?: 'convertVideo' | 'trustWorkspace' | 'openFfmpegSettings';
    }
    | { type: 'subtitles'; vtt: string; label: string }
    | { type: 'audioReset' }
    | { type: 'audioSrc'; url: string }
    | { type: 'audioNone' }
    | { type: 'audioError' }
    | { type: 'audioUntrusted' };

/** Actions the webview can ask the host to perform. */
export type WebviewAction =
    | 'openExternal'
    | 'copyPath'
    | 'trustWorkspace'
    | 'openFfmpegSettings'
    | 'copyFfmpegCommand'
    | 'convertVideo'
    | 'cancelVideoConversion';

/** Messages the webview sends to the extension host. */
export type WebviewToHost =
    | { type: 'ready' }
    | { type: 'progress'; time: number }
    | { type: 'videoUnavailable' }
    | { type: 'error'; message: string }
    | { type: 'action'; name: WebviewAction }
    | { type: 'savePreferences'; preferences: Preferences };
