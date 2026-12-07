import * as vscode from 'vscode';
import { VideoConversionCache, VideoConversionError } from '../media/videoConversion';
import type { VideoConversion } from '../media/videoConversion';
import type { HostToWebview } from '../shared/protocol';
import { findConfiguredFfmpeg, findConfiguredFfprobe } from './configuredFfmpeg';

export class VideoFallbackController {
    private offered = false;
    private disposed = false;
    private pending?: { conversion?: VideoConversion };
    private selected?: VideoConversion;

    constructor(
        private readonly cache: VideoConversionCache,
        private readonly input: string,
        private readonly post: (message: HostToWebview) => void,
        private readonly replaceSource: (file: string) => void,
    ) {}

    public restore(): Promise<string> | undefined {
        if (!this.disposed && vscode.workspace.isTrusted) {
            this.selected = this.cache.getCached(this.input);
        }
        return this.selected?.result;
    }

    public offer(): void {
        if (this.disposed || this.pending) return;
        if (this.selected) {
            this.post({
                type: 'videoFallback', state: 'failed',
                message: 'This editor could not play the converted H.264 video.',
            });
            return;
        }
        this.offered = true;
        const trusted = vscode.workspace.isTrusted;
        this.post({
            type: 'videoFallback', state: 'offered', action: trusted ? 'convertVideo' : 'trustWorkspace',
            message: trusted
                ? 'This MP4 has no playable video track. Convert it to H.264 to play it here.'
                : 'Trust this workspace to convert the video with FFmpeg.',
        });
    }

    public onWorkspaceTrusted(): void {
        if (this.offered) this.offer();
    }

    public async convert(): Promise<void> {
        if (this.disposed || !this.offered || this.pending || this.selected || !vscode.workspace.isTrusted) return;
        const attempt: { conversion?: VideoConversion } = {};
        this.pending = attempt;
        this.post({ type: 'videoFallback', state: 'converting', message: 'Converting video to H.264…' });
        try {
            const ffmpeg = await findConfiguredFfmpeg();
            if (this.pending !== attempt) return;
            if (!ffmpeg) {
                this.post({
                    type: 'videoFallback', state: 'failed', action: 'openFfmpegSettings',
                    message: 'FFmpeg could not start. Install it or set its path, then reopen the video.',
                });
                return;
            }
            if (!vscode.workspace.isTrusted) {
                this.pending = undefined;
                this.offer();
                return;
            }
            const conversion = this.cache.convert(ffmpeg, this.input, percent => {
                if (this.pending === attempt && percent !== undefined) {
                    this.post({ type: 'videoFallback', state: 'converting', message: 'Converting video to H.264… ' + percent + '%' });
                }
            }, findConfiguredFfprobe(ffmpeg));
            attempt.conversion = conversion;
            const file = await conversion.result;
            if (this.pending !== attempt) return;
            this.replaceSource(file);
            this.selected = conversion;
            this.offered = false;
        } catch (error) {
            if (this.pending === attempt) {
                this.post({
                    type: 'videoFallback', state: 'failed',
                    message: error instanceof VideoConversionError ? error.message : 'The video could not be converted.',
                    action: error instanceof VideoConversionError && !error.retryable ? undefined : 'convertVideo',
                });
            }
        } finally {
            if (this.pending === attempt) this.pending = undefined;
            if (attempt.conversion !== this.selected) attempt.conversion?.release();
        }
    }

    public cancel(): void {
        const attempt = this.pending;
        if (!attempt) return;
        this.pending = undefined;
        attempt.conversion?.release();
        this.offer();
    }

    public dispose(): void {
        this.disposed = true;
        const attempt = this.pending;
        this.pending = undefined;
        attempt?.conversion?.release();
        this.selected?.release();
    }
}
