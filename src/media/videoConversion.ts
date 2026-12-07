import { execFile, spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createInterface } from 'node:readline';
import { resolveFfmpegOverride } from './audio';

const CACHE_PREFIX = 'unmute-video-converted-';
const CACHE_MAX_BYTES = 512 * 1024 * 1024;
const CACHE_MAX_AGE = 60 * 60 * 1000;
const VIDEO_ARGS = [
    '-map', '0:V:0', '-map', '0:a?', '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '23',
    '-vf', 'pad=ceil(iw/2)*2:ceil(ih/2)*2', '-pix_fmt', 'yuv420p', '-c:a', 'copy',
    '-vsync', 'passthrough', '-movflags', '+faststart', '-f', 'mp4',
];
const INPUT_ARGS = ['-protocol_whitelist', 'file', '-f', 'mov'];

/** A previously active extension host can leave its private directory behind. */
export function pruneAbandonedVideoCaches(tmpDir = os.tmpdir()): void {
    let entries: fs.Dirent[];
    try {
        entries = fs.readdirSync(tmpDir, { withFileTypes: true });
    } catch {
        return;
    }
    const uid = process.getuid?.();
    for (const entry of entries) {
        if (!entry.isDirectory() || !entry.name.startsWith(CACHE_PREFIX)) continue;
        const owner = /^([1-9][0-9]*)-[a-zA-Z0-9]{6}$/.exec(entry.name.slice(CACHE_PREFIX.length));
        if (!owner || !hostHasExited(Number(owner[1]))) continue;

        const directory = path.join(tmpDir, entry.name);
        try {
            const stat = fs.lstatSync(directory);
            if (stat.isDirectory() && (uid === undefined || stat.uid === uid)) {
                fs.rmSync(directory, { recursive: true, force: true });
            }
        } catch {
            // Another host may already have removed it, or a child still has a file open.
        }
    }
}

function hostHasExited(pid: number): boolean {
    try {
        // Signal zero checks existence without signalling the process.
        process.kill(pid, 0);
        return false;
    } catch (error) {
        return (error as NodeJS.ErrnoException).code === 'ESRCH';
    }
}

export function resolveFfprobe(ffmpeg: string, workspaceRoots: string[]): string | undefined {
    const name = process.platform === 'win32' ? 'ffprobe.exe' : 'ffprobe';
    let directories: string[];
    if (path.isAbsolute(ffmpeg)) {
        directories = [path.dirname(ffmpeg)];
        try {
            directories.unshift(path.dirname(fs.realpathSync.native(ffmpeg)));
        } catch {
            // The configured FFmpeg may have been moved since it was discovered.
        }
    } else {
        directories = (process.env.PATH ?? '').split(path.delimiter).filter(directory => path.isAbsolute(directory));
    }

    for (const directory of new Set(directories)) {
        try {
            const candidate = fs.realpathSync.native(path.join(directory, name));
            if (resolveFfmpegOverride(candidate, workspaceRoots) && fs.statSync(candidate).isFile()) {
                fs.accessSync(candidate, fs.constants.X_OK);
                return candidate;
            }
        } catch {
            // FFprobe is optional. Check the next installation, if any.
        }
    }
    return undefined;
}

export class VideoConversionError extends Error {
    constructor(message: string, public readonly retryable = true) {
        super(message);
    }
}

type Progress = (percent?: number) => void;

export interface VideoConversion {
    readonly result: Promise<string>;
    release(): void;
}

interface Job {
    input: string;
    result: Promise<string>;
    abort: AbortController;
    users: Set<Progress>;
    output?: { file: string; bytes: number };
    lastUsed: number;
}

/** Finished files are private to this extension host and survive closing a tab. */
export class VideoConversionCache {
    private directory: string | undefined;
    private readonly jobs = new Map<string, Job>();
    private readonly running = new Set<Job>();
    private disposed = false;

    public getCached(input: string): VideoConversion | undefined {
        if (this.disposed || ![...this.jobs.values()].some(job => job.input === input && job.output)) {
            return undefined;
        }
        this.prune();
        try {
            const job = this.jobs.get(fileKey(input));
            if (job?.output && fs.existsSync(job.output.file)) {
                return this.acquire(job, () => {});
            }
        } catch {
            // The source may have been moved or replaced since it was converted.
        }
        return undefined;
    }

    public convert(ffmpeg: string, input: string, onProgress: Progress, ffprobe?: string): VideoConversion {
        if (this.disposed) {
            throw new VideoConversionError('The video editor has closed.');
        }
        this.prune();
        const key = fileKey(input);
        const existing = this.jobs.get(key);
        if (existing && (!existing.output || fs.existsSync(existing.output.file))) {
            return this.acquire(existing, onProgress);
        }

        const directory = this.directory ??= fs.mkdtempSync(path.join(os.tmpdir(), CACHE_PREFIX + process.pid + '-'));
        const output = path.join(directory, key + '.mp4');
        const abort = new AbortController();
        const users = new Set<Progress>();
        const result = convertVideo(ffmpeg, ffprobe, input, key, output, abort.signal, percent => {
            for (const user of users) user(percent);
        }).then(info => {
            job.output = info;
            job.lastUsed = Date.now();
            this.prune();
            return info.file;
        }).catch((error: unknown) => {
            if (this.jobs.get(key) === job) this.jobs.delete(key);
            throw error;
        }).finally(() => {
            this.running.delete(job);
        });
        const job: Job = { input, result, abort, users, lastUsed: Date.now() };
        this.jobs.set(key, job);
        this.running.add(job);
        return this.acquire(job, onProgress);
    }

    private acquire(job: Job, onProgress: Progress): VideoConversion {
        // Each lease owns its own reference, even if callbacks are shared.
        const listener: Progress = (percent) => onProgress(percent);
        job.users.add(listener);
        job.lastUsed = Date.now();
        return {
            result: job.result,
            release: () => {
                if (!job.users.delete(listener)) return;
                job.lastUsed = Date.now();
                if (job.users.size === 0 && !job.output) {
                    for (const [key, current] of this.jobs) {
                        if (current === job) this.jobs.delete(key);
                    }
                    job.abort.abort();
                }
                this.prune();
            },
        };
    }

    private prune(): void {
        const completed = [...this.jobs.entries()].filter(([, job]) => job.output);
        let bytes = completed.reduce((total, [, job]) => total + (job.output?.bytes ?? 0), 0);
        const cutoff = Date.now() - CACHE_MAX_AGE;
        for (const [key, job] of completed.sort((a, b) => a[1].lastUsed - b[1].lastUsed)) {
            if (!job.output || job.users.size > 0 || (job.lastUsed >= cutoff && bytes <= CACHE_MAX_BYTES)) {
                continue;
            }
            try {
                fs.rmSync(job.output.file, { force: true });
                this.jobs.delete(key);
                bytes -= job.output.bytes;
            } catch {
                // A busy file can be retried on the next cache access.
            }
        }
    }

    public dispose(): void {
        if (this.disposed) return;
        this.disposed = true;
        const running = [...this.running];
        for (const job of running) job.abort.abort();
        this.jobs.clear();
        const directory = this.directory;
        if (directory) {
            void Promise.allSettled(running.map(job => job.result)).then(() => {
                try {
                    fs.rmSync(directory, { recursive: true, force: true });
                } catch {
                    // The operating system can clear this private temporary directory.
                }
            });
        }
    }
}

function fileKey(input: string): string {
    const stat = fs.statSync(input);
    if (!stat.isFile()) throw new VideoConversionError('The original video is unavailable.');
    return createHash('sha256')
        .update(JSON.stringify([input, stat.dev, stat.ino, stat.size, stat.mtimeMs, stat.ctimeMs, VIDEO_ARGS]))
        .digest('hex');
}

async function probeDuration(ffprobe: string | undefined, input: string, signal: AbortSignal): Promise<number | undefined> {
    if (!ffprobe) return undefined;
    const stdout = await new Promise<string | undefined>((resolve, reject) => {
        execFile(ffprobe, [
            '-v', 'error', ...INPUT_ARGS, '-select_streams', 'V:0',
            '-show_entries', 'stream=codec_name:format=duration', '-of', 'json', input,
        ], { signal, timeout: 15000, maxBuffer: 64 * 1024, windowsHide: true }, (error, data) => {
            if (signal.aborted) reject(signal.reason);
            else if (error?.code === 'ENOENT') resolve(undefined);
            else if (error) reject(new VideoConversionError('FFmpeg could not read the original MP4.'));
            else resolve(data);
        });
    });
    signal.throwIfAborted();
    if (stdout === undefined) return undefined;
    const probe = JSON.parse(stdout) as { streams?: { codec_name?: string }[]; format?: { duration?: string } };
    if (probe.streams?.[0]?.codec_name !== 'mpeg4') {
        throw new VideoConversionError('This conversion supports MP4 videos encoded with MPEG-4 Part 2 (mp4v).', false);
    }
    const duration = Number(probe.format?.duration);
    return Number.isFinite(duration) && duration > 0 ? duration : undefined;
}

async function convertVideo(
    ffmpeg: string, ffprobe: string | undefined, input: string, key: string, output: string,
    signal: AbortSignal, onProgress: Progress,
): Promise<{ file: string; bytes: number }> {
    const duration = await probeDuration(ffprobe, input, signal);
    const temporary = path.join(path.dirname(output), randomUUID() + '.part.mp4');
    try {
        await encode(ffmpeg, input, temporary, duration, signal, onProgress);
        signal.throwIfAborted();
        if (fileKey(input) !== key) {
            throw new VideoConversionError('The original file changed during conversion. Reopen it to try again.');
        }
        const bytes = fs.statSync(temporary).size;
        if (bytes === 0) throw new VideoConversionError('FFmpeg produced an empty video.');
        fs.renameSync(temporary, output);
        return { file: output, bytes };
    } finally {
        try { fs.rmSync(temporary, { force: true }); } catch { /* best-effort cleanup */ }
    }
}

function encode(
    ffmpeg: string, input: string, output: string, duration: number | undefined,
    signal: AbortSignal, onProgress: Progress,
): Promise<void> {
    return new Promise((resolve, reject) => {
        signal.throwIfAborted();
        const child = spawn(ffmpeg, [
            '-xerror', '-nostdin', '-hide_banner', '-loglevel', 'error', '-nostats', '-progress', 'pipe:1',
            ...INPUT_ARGS, '-i', input, ...VIDEO_ARGS, output,
        ], { signal, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
        let stderr = '';
        let failure: Error | undefined;
        let lastPercent: number | undefined;
        child.stderr.setEncoding('utf8').on('data', (text: string) => {
            stderr = (stderr + text).slice(-4096);
        });
        createInterface({ input: child.stdout }).on('line', (line) => {
            if (!duration || !line.startsWith('out_time_us=') || signal.aborted) return;
            const seconds = Number(line.slice('out_time_us='.length)) / 1_000_000;
            if (!Number.isFinite(seconds)) return;
            const percent = Math.min(99, Math.max(0, Math.floor(seconds / duration * 100)));
            if (percent !== lastPercent) {
                lastPercent = percent;
                onProgress(percent);
            }
        });
        child.on('error', error => { failure = error; });
        child.once('close', code => {
            // Wait for the process and its pipes to close before removing its output.
            if (signal.aborted) reject(signal.reason);
            else if (code === 0 && !failure) resolve();
            else if (/unknown encoder|encoder not found/i.test(stderr)) {
                reject(new VideoConversionError('This FFmpeg build does not include the libx264 H.264 encoder.', false));
            } else {
                reject(new VideoConversionError('FFmpeg could not convert this video.'));
            }
        });
    });
}
