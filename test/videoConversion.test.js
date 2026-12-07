'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { VideoConversionCache } = require('../out/media/videoConversion.js');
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
    const first = cache.convert(ffmpeg, input, () => {});
    const second = cache.convert(ffmpeg, input, (percent) => progress.push(percent));
    assert.equal(first.result, second.result);
    first.release();
    const output = await second.result;
    assert.notEqual(output, input);
    assert.deepEqual(fs.readFileSync(input), original);

    const ffprobeName = process.platform === 'win32' ? 'ffprobe.exe' : 'ffprobe';
    const ffprobe = path.isAbsolute(ffmpeg) ? path.join(path.dirname(ffmpeg), ffprobeName) : ffprobeName;
    const probe = await promisify(execFile)(ffprobe, [
        '-v', 'error', '-show_entries', 'stream=codec_name,start_time', '-of', 'json', output,
    ]).catch(error => {
        if (error.code !== 'ENOENT') throw error;
        return null;
    });
    if (probe) {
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
