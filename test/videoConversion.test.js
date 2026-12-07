'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { execFile, spawnSync } = require('node:child_process');
const { promisify } = require('node:util');
const { VideoConversionCache, pruneAbandonedVideoCaches, resolveFfprobe } = require('../out/media/videoConversion.js');
const { discoverFfmpeg } = require('../test-support/ffmpeg.js');
const { execFileAsync } = require('../test-support/exec.js');
const { makeTempDir } = require('../test-support/tmp.js');

async function sample(ffmpeg, dir) {
    const input = path.join(dir, 'delayed mp4v.mp4');
    await execFileAsync(ffmpeg, [
        '-itsoffset', '0.5', '-f', 'lavfi', '-i', 'testsrc2=duration=1:size=160x120:rate=20',
        '-f', 'lavfi', '-i', 'sine=frequency=440:duration=1.5',
        '-map', '0:v:0', '-map', '1:a:0', '-c:v', 'mpeg4', '-c:a', 'aac', input,
    ]);
    return input;
}

test('mp4v conversion shares a job, preserves audio timing, and invalidates edited inputs', async (t) => {
    const ffmpeg = await discoverFfmpeg();
    if (!ffmpeg) return t.skip('ffmpeg unavailable');
    const dir = makeTempDir('unmute-video-mp4v-test');
    const cache = new VideoConversionCache();
    t.after(() => {
        cache.dispose();
        fs.rmSync(dir, { recursive: true, force: true });
    });

    const input = await sample(ffmpeg, dir);
    const original = fs.readFileSync(input);
    const progress = [];
    const ffprobe = resolveFfprobe(ffmpeg, []);
    const first = cache.convert(ffmpeg, input, () => {}, ffprobe);
    const second = cache.convert(ffmpeg, input, (percent) => progress.push(percent), ffprobe);
    assert.equal(first.result, second.result);
    first.release();
    const output = await second.result;
    assert.notEqual(output, input);
    assert.deepEqual(fs.readFileSync(input), original);

    if (ffprobe) {
        const probe = await promisify(execFile)(ffprobe, [
            '-v', 'error', '-show_entries', 'stream=codec_name,start_time', '-of', 'json', output,
        ]);
        assert.deepEqual(JSON.parse(probe.stdout).streams, [
            { codec_name: 'h264', start_time: '0.500000' },
            { codec_name: 'aac', start_time: '0.000000' },
        ]);
        assert.ok(progress.length > 0 && progress.every(n => n >= 0 && n < 100));
    }
    await execFileAsync(ffmpeg, ['-v', 'error', '-i', output, '-f', 'null', '-']);

    second.release();
    const cached = cache.getCached(input);
    assert.equal(await cached?.result, output);
    cached.release();
    fs.appendFileSync(input, '\0');
    assert.equal(cache.getCached(input), undefined);
});

test('cancelling the last lease leaves no cached output and permits a retry', async (t) => {
    const ffmpeg = await discoverFfmpeg();
    if (!ffmpeg) return t.skip('ffmpeg unavailable');
    const dir = makeTempDir('unmute-video-cancel-test');
    const cache = new VideoConversionCache();
    t.after(() => {
        cache.dispose();
        fs.rmSync(dir, { recursive: true, force: true });
    });

    const input = await sample(ffmpeg, dir);
    const pending = cache.convert(ffmpeg, input, () => {});
    pending.release();
    await assert.rejects(pending.result, { name: 'AbortError' });
    assert.equal(cache.getCached(input), undefined);
    const retry = cache.convert(ffmpeg, input, () => {});
    const output = await retry.result;
    assert.ok(fs.statSync(output).size > 0);
    assert.deepEqual(fs.readdirSync(path.dirname(output)), [path.basename(output)]);
    retry.release();
});

test('a truncated MP4 is rejected and does not leave a partial conversion in the cache', async (t) => {
    const ffmpeg = await discoverFfmpeg();
    if (!ffmpeg) return t.skip('ffmpeg unavailable');
    const dir = makeTempDir('unmute-video-truncated-test');
    const cache = new VideoConversionCache();
    t.after(() => {
        cache.dispose();
        fs.rmSync(dir, { recursive: true, force: true });
    });

    const complete = path.join(dir, 'complete.mp4');
    const truncated = path.join(dir, 'truncated.mp4');
    await execFileAsync(ffmpeg, [
        '-f', 'lavfi', '-i', 'testsrc2=duration=6:size=320x240:rate=24',
        '-c:v', 'mpeg4', '-movflags', '+faststart', complete,
    ]);
    const bytes = fs.readFileSync(complete);
    fs.writeFileSync(truncated, bytes.subarray(0, Math.floor(bytes.length / 2)));

    const ffprobe = resolveFfprobe(ffmpeg, []);
    const interrupted = cache.convert(ffmpeg, truncated, () => {}, ffprobe);
    await assert.rejects(interrupted.result, /could not convert this video/);
    interrupted.release();
    assert.equal(cache.getCached(truncated), undefined);

    const normal = cache.convert(ffmpeg, complete, () => {}, ffprobe);
    const output = await normal.result;
    assert.deepEqual(fs.readdirSync(path.dirname(output)), [path.basename(output)]);
    normal.release();
});

test('only an FFprobe outside the workspace can be selected', (t) => {
    const dir = makeTempDir('unmute-video-ffprobe-test');
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const tools = path.join(dir, 'tools');
    const workspace = path.join(dir, 'workspace');
    fs.mkdirSync(tools);
    fs.mkdirSync(workspace);
    const name = process.platform === 'win32' ? 'ffprobe.exe' : 'ffprobe';
    const ffmpeg = path.join(tools, 'ffmpeg');
    const workspaceFfmpeg = path.join(workspace, 'ffmpeg');
    const workspaceProbe = path.join(workspace, name);
    const installedProbe = path.join(tools, name);
    fs.writeFileSync(ffmpeg, '', { mode: 0o700 });
    fs.writeFileSync(workspaceProbe, '', { mode: 0o700 });
    try {
        fs.symlinkSync(ffmpeg, workspaceFfmpeg, 'file');
    } catch (error) {
        if (process.platform === 'win32' && error.code === 'EPERM') return t.skip('symlinks unavailable');
        throw error;
    }

    assert.equal(resolveFfprobe(workspaceFfmpeg, [workspace]), undefined);
    fs.writeFileSync(installedProbe, '', { mode: 0o700 });
    assert.equal(resolveFfprobe(workspaceFfmpeg, [workspace]), fs.realpathSync(installedProbe));

    fs.unlinkSync(installedProbe);
    fs.symlinkSync(workspaceProbe, installedProbe, 'file');
    assert.equal(resolveFfprobe(ffmpeg, [workspace]), undefined);
});

test('startup removes an exited host cache and leaves live and unrecognized directories', (t) => {
    const dir = makeTempDir('unmute-video-orphan-test');
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const live = fs.mkdtempSync(path.join(dir, 'unmute-video-converted-' + process.pid + '-'));
    const unrelated = fs.mkdtempSync(path.join(dir, 'other-cache-'));
    fs.writeFileSync(path.join(live, 'live.mp4'), 'active conversion');

    const child = spawnSync(process.execPath, ['-e', [
        'const fs = require("node:fs");',
        'const path = require("node:path");',
        'const dir = fs.mkdtempSync(path.join(process.argv[1], "unmute-video-converted-" + process.pid + "-"));',
        'fs.writeFileSync(path.join(dir, "abandoned.mp4"), "finished conversion");',
        'console.log(dir);',
    ].join('\n'), dir], { encoding: 'utf8' });
    assert.equal(child.status, 0, child.stderr);
    const abandoned = child.stdout.trim();
    assert.ok(fs.existsSync(abandoned));

    pruneAbandonedVideoCaches(dir);

    assert.equal(fs.existsSync(abandoned), false);
    assert.equal(fs.readFileSync(path.join(live, 'live.mp4'), 'utf8'), 'active conversion');
    assert.ok(fs.existsSync(unrelated));
});
