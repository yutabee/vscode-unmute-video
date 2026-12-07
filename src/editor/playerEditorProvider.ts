import * as vscode from 'vscode';
import * as fs from 'fs';
import * as path from 'path';
import * as crypto from 'crypto';
import { StreamServer } from '../server/streamServer';
import { AudioExtractionController } from './audioExtractionController';
import { VideoFallbackController } from './videoFallbackController';
import { VideoConversionCache } from '../media/videoConversion';
import { isNativeAudioFormat } from '../media/mediaFormat';
import { resolveSeekStep } from '../shared/config';
import { ffmpegInstallHint } from '../shared/ffmpegInstall';
import { clampPreferences } from '../shared/preferences';
import type { Preferences } from '../shared/preferences';
import { resumeKey } from '../shared/resume';
import { sidecarCandidates, srtToVtt } from '../media/subtitles';
import type { HostToWebview, WebviewToHost } from '../shared/protocol';

const PREFS_KEY = 'unmuteVideo.preferences';

type SidecarSubtitles = {
    vtt: string;
    label: string;
};

/**
 * Custom editor that plays .mp4/.mov/.m4v files WITH sound inside VS Code.
 *
 * The webview's Chromium build cannot decode AAC, so the <video> is played muted
 * and a separately-extracted MP3 (via ffmpeg on the host) is played in sync as
 * the audible track. Both media files are streamed from a loopback HTTP server.
 */
export class PlayerEditorProvider implements vscode.CustomReadonlyEditorProvider, vscode.Disposable {
    public static readonly viewType = 'unmuteVideo.viewer';

    private readonly closeEditors = new Set<() => void>();
    private readonly conversions = new VideoConversionCache();
    private disposed = false;

    constructor(private readonly context: vscode.ExtensionContext) {}

    public dispose(): void {
        this.disposed = true;
        for (const close of this.closeEditors) {
            close();
        }
        this.conversions.dispose();
    }

    public openCustomDocument(uri: vscode.Uri): vscode.CustomDocument {
        // This editor is read-only, so the document is just the uri plus a no-op
        // dispose.
        return {
            uri,
            dispose(): void {
                /* nothing to clean up */
            },
        };
    }

    public async resolveCustomEditor(
        document: vscode.CustomDocument,
        webviewPanel: vscode.WebviewPanel,
    ): Promise<void> {
        if (this.disposed) {
            return;
        }

        // Chromium queues media requests per host and port. Give each panel its
        // own port so long transfers in other panels can't block its playback.
        const server = new StreamServer();
        const subscriptions: vscode.Disposable[] = [];
        const close = (): void => {
            if (!this.closeEditors.delete(close)) {
                return;
            }
            try {
                for (const subscription of subscriptions) {
                    subscription.dispose();
                }
            } finally {
                server.dispose();
            }
        };
        this.closeEditors.add(close);
        subscriptions.push(webviewPanel.onDidDispose(close));

        try {
            await server.start();
            if (this.closeEditors.has(close)) {
                this.initializeWebview(document, webviewPanel, server, subscriptions);
            }
        } catch (error) {
            if (this.closeEditors.has(close)) {
                close();
                throw error;
            }
        }
    }

    private initializeWebview(
        document: vscode.CustomDocument,
        webviewPanel: vscode.WebviewPanel,
        server: StreamServer,
        subscriptions: vscode.Disposable[],
    ): void {
        const fsPath = document.uri.fsPath;
        const stateKey = resumeKey(fsPath);
        const saved = this.context.workspaceState.get<number>(stateKey) ?? 0;
        const nativeAudio = isNativeAudioFormat(fsPath);
        const seekStep = resolveSeekStep(vscode.workspace.getConfiguration('unmuteVideo').get('seekStep'));
        const mediaDir = vscode.Uri.joinPath(this.context.extensionUri, 'media');
        const webview = webviewPanel.webview;

        webview.options = {
            enableScripts: true,
            localResourceRoots: [mediaDir],
        };

        let videoToken = server.register(fsPath);
        let handledReady = false;
        let closed = false;
        let sourcePath = fsPath;

        // Outgoing messages are checked against the shared protocol type.
        const post = (message: HostToWebview): void => {
            void webview.postMessage(message);
        };

        const currentPreferences = (): Preferences => clampPreferences(this.context.globalState.get(PREFS_KEY));

        let audio: AudioExtractionController | undefined;
        const startAudio = (showPending: boolean): void => {
            audio?.dispose();
            audio = new AudioExtractionController(server, sourcePath, message => {
                post(message.type === 'init' ? { ...message, name: path.basename(fsPath) } : message);
            }, currentPreferences, saved, seekStep);
            audio.start(showPending);
        };

        const setSource = (file: string): void => {
            if (file !== sourcePath) {
                const nextToken = server.register(file);
                server.unregister(videoToken);
                videoToken = nextToken;
                sourcePath = file;
            }
        };

        const postSource = (autoplay = false): void => {
            post({
                type: 'videoSrc', url: server.urlFor(videoToken), nativeAudio,
                fallback: fallback ? (sourcePath === fsPath ? 'original' : 'converted') : undefined,
                autoplay,
            });
        };

        const fallback = path.extname(fsPath).toLowerCase() === '.mp4'
            ? new VideoFallbackController(this.conversions, fsPath, post, file => {
                setSource(file);
                post({ type: 'audioReset' });
                postSource(true);
                startAudio(false);
            })
            : undefined;
        subscriptions.push({
            dispose(): void {
                closed = true;
                audio?.dispose();
                fallback?.dispose();
            },
        });

        const postSidecarSubtitles = (): void => {
            const subtitles = this.readSidecarSubtitles(fsPath);
            if (subtitles !== undefined) {
                post({ type: 'subtitles', vtt: subtitles.vtt, label: subtitles.label });
            }
        };

        const postInit = (audioPending: boolean, ffmpegMissing: boolean, initNativeAudio: boolean): void => {
            post({
                type: 'init',
                name: path.basename(fsPath),
                audioPending,
                ffmpegMissing,
                ffmpegInstall: ffmpegMissing ? ffmpegInstallHint(process.platform) : null,
                nativeAudio: initNativeAudio,
                resumeTime: saved,
                preferences: currentPreferences(),
                seekStep,
            });
        };

        const messageListener = webview.onDidReceiveMessage(async (message: WebviewToHost) => {
            if (!message || typeof message.type !== 'string') {
                return;
            }

            switch (message.type) {
                case 'ready': {
                    if (handledReady) {
                        return;
                    }
                    handledReady = true;
                    if (nativeAudio) {
                        postInit(false, false, true);
                        postSource();
                        postSidecarSubtitles();
                        return;
                    }

                    const cached = fallback?.restore();
                    if (cached) {
                        const file = await cached;
                        if (closed) return;
                        setSource(file);
                    }
                    const trusted = vscode.workspace.isTrusted;
                    postInit(trusted, false, false);
                    postSource();
                    postSidecarSubtitles();

                    if (trusted) {
                        startAudio(false);
                    } else {
                        post({ type: 'audioUntrusted' });
                        subscriptions.push(vscode.workspace.onDidGrantWorkspaceTrust(() => {
                            if (!closed) {
                                startAudio(true);
                                fallback?.onWorkspaceTrusted();
                            }
                        }));
                    }
                    break;
                }

                case 'videoUnavailable': {
                    if (handledReady) fallback?.offer();
                    break;
                }

                case 'error': {
                    const text = typeof message.message === 'string' ? message.message : 'Unknown error';
                    vscode.window.showErrorMessage(`Unmute Video: ${text}`);
                    break;
                }

                case 'progress': {
                    if (Number.isFinite(message.time) && message.time > 0) {
                        void this.context.workspaceState.update(stateKey, message.time);
                    }
                    break;
                }

                case 'action': {
                    // Explicit allowlist: every branch is a known action. An
                    // unknown name is logged rather than silently ignored so
                    // boundary drift (webview/host protocol mismatch) is observable.
                    switch (message.name) {
                        case 'convertVideo':
                            await fallback?.convert();
                            break;
                        case 'cancelVideoConversion':
                            fallback?.cancel();
                            break;
                        case 'openExternal':
                            void vscode.env.openExternal(document.uri);
                            break;
                        case 'copyPath':
                            void vscode.env.clipboard.writeText(fsPath);
                            void vscode.window.showInformationMessage('Unmute Video: file path copied to clipboard.');
                            break;
                        case 'trustWorkspace':
                            // Open the Workspace Trust editor; the user decides — we
                            // never grant trust. Skip when already trusted so the
                            // command can't be replayed pointlessly.
                            if (!vscode.workspace.isTrusted) {
                                void vscode.commands.executeCommand('workbench.trust.manage').then(undefined, () => {
                                    void vscode.window.showWarningMessage('Unmute Video: could not open Workspace Trust settings.');
                                });
                            }
                            break;
                        case 'copyFfmpegCommand': {
                            // Only while the hint is actually on screen. Without
                            // this the webview could overwrite the clipboard at
                            // any moment - before `ready`, or for a .webm that
                            // never needed ffmpeg at all.
                            if (!audio?.isFfmpegMissing()) {
                                break;
                            }
                            // Resolved here rather than taken from the webview:
                            // the clipboard text must come from the host's own
                            // platform, not from whatever the webview echoes back.
                            const hint = ffmpegInstallHint(process.platform);
                            if (hint === null) {
                                void vscode.window.showWarningMessage('Unmute Video: no install command is known for this platform. See https://ffmpeg.org/download.html');
                                break;
                            }
                            void vscode.env.clipboard.writeText(hint.command);
                            void vscode.window.showInformationMessage(`Unmute Video: copied "${hint.command}" to the clipboard.`);
                            break;
                        }
                        case 'openFfmpegSettings':
                            void vscode.commands.executeCommand('workbench.action.openSettings', 'unmuteVideo.ffmpegPath').then(undefined, () => {
                                void vscode.window.showWarningMessage('Unmute Video: could not open settings.');
                            });
                            break;
                        default:
                            console.warn(`Unmute Video: ignoring unknown webview action "${String(message.name)}"`);
                            break;
                    }
                    break;
                }

                case 'savePreferences': {
                    void this.context.globalState.update(PREFS_KEY, clampPreferences(message.preferences));
                    break;
                }

                default:
                    break;
            }
        });

        subscriptions.push(messageListener);
        webview.html = this.buildHtml(webview, mediaDir, server.getPort());
    }

    private readSidecarSubtitles(videoFsPath: string): SidecarSubtitles | undefined {
        for (const candidate of sidecarCandidates(videoFsPath)) {
            try {
                if (!fs.existsSync(candidate) || !fs.statSync(candidate).isFile()) {
                    continue;
                }

                const text = fs.readFileSync(candidate, 'utf8');
                const vtt = path.extname(candidate).toLowerCase() === '.srt'
                    ? srtToVtt(text)
                    : text;
                return {
                    vtt,
                    label: path.basename(candidate),
                };
            } catch {
                return undefined;
            }
        }
        return undefined;
    }

    /**
     * Read media/player.html and substitute the CSP / nonce / style / script
     * tokens. The CSP must exactly match what the contract specifies so the
     * webview can load media from the loopback server.
     */
    private buildHtml(webview: vscode.Webview, mediaDir: vscode.Uri, port: number): string {
        const htmlPath = vscode.Uri.joinPath(mediaDir, 'player.html').fsPath;
        const template = fs.readFileSync(htmlPath, 'utf8');

        const nonce = crypto.randomBytes(16).toString('hex');
        const styleUri = webview.asWebviewUri(vscode.Uri.joinPath(mediaDir, 'player.css'));
        const scriptUri = webview.asWebviewUri(vscode.Uri.joinPath(mediaDir, 'player.js'));
        const cspSource = webview.cspSource;

        const csp = [
            "default-src 'none'",
            `img-src ${cspSource} data:`,
            `style-src ${cspSource}`,
            `font-src ${cspSource}`,
            `script-src 'nonce-${nonce}'`,
            `media-src http://127.0.0.1:${port} blob:`,
        ].join('; ');

        return template
            .replace(/{{CSP}}/g, csp)
            .replace(/{{PORT}}/g, String(port))
            .replace(/{{NONCE}}/g, nonce)
            .replace(/{{STYLE}}/g, styleUri.toString())
            .replace(/{{SCRIPT}}/g, scriptUri.toString());
    }
}
