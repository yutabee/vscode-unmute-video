'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');
const { makeTempDir } = require('../test-support/tmp.js');

const uri = (fsPath) => ({ fsPath, toString: () => fsPath });
const vscode = {
    Uri: { joinPath: (base, ...parts) => uri(path.join(base.fsPath, ...parts)) },
    workspace: {
        getConfiguration: () => ({ get: () => undefined }),
        isTrusted: false,
        onDidGrantWorkspaceTrust: () => ({ dispose() {} }),
    },
};
const realLoad = Module._load;
Module._load = function (request, ...args) {
    return request === 'vscode' ? vscode : realLoad.call(this, request, ...args);
};
const { PlayerEditorProvider } = require('../out/editor/playerEditorProvider.js');
Module._load = realLoad;

function makePanel() {
    const onClose = new Set();
    const onMessage = new Set();
    const posted = [];

    return {
        webview: {
            cspSource: 'https://webview.example',
            asWebviewUri: (resource) => resource,
            async postMessage(message) {
                posted.push(message);
                return true;
            },
            onDidReceiveMessage(listener) {
                onMessage.add(listener);
                return { dispose: () => onMessage.delete(listener) };
            },
        },
        onDidDispose(listener) {
            onClose.add(listener);
            return { dispose: () => onClose.delete(listener) };
        },
        posted,
        async send(message) {
            for (const listener of onMessage) await listener(message);
        },
        async ready() {
            await this.send({ type: 'ready' });
            return posted.find(({ type }) => type === 'videoSrc')?.url;
        },
        close() {
            for (const listener of onClose) listener();
        },
    };
}

async function range(url) {
    const response = await fetch(url, {
        headers: { Range: 'bytes=1-4', Connection: 'close' },
        signal: AbortSignal.timeout(5000),
    });
    return { status: response.status, body: await response.text() };
}

test('split panels have independent stream servers and CSPs', async (t) => {
    const dir = makeTempDir('player-editor');
    const file = path.join(dir, 'split.webm');
    fs.writeFileSync(file, 'abcdefg');

    const provider = new PlayerEditorProvider({
        extensionUri: uri(path.join(__dirname, '..')),
        workspaceState: new Map(),
        globalState: new Map(),
    });
    t.after(() => {
        provider.dispose();
        fs.rmSync(dir, { recursive: true, force: true });
    });

    const document = provider.openCustomDocument(uri(file));
    const first = makePanel();
    const second = makePanel();
    await Promise.all([
        provider.resolveCustomEditor(document, first),
        provider.resolveCustomEditor(document, second),
    ]);

    const firstUrl = new URL(await first.ready());
    const secondUrl = new URL(await second.ready());
    assert.notEqual(firstUrl.port, secondUrl.port);
    assert.ok(first.webview.html.includes(`media-src ${firstUrl.origin} blob:`));
    assert.ok(second.webview.html.includes(`media-src ${secondUrl.origin} blob:`));
    assert.ok(first.webview.html.includes(`name="unmute-video-stream-port" content="${firstUrl.port}"`));
    assert.ok(second.webview.html.includes(`name="unmute-video-stream-port" content="${secondUrl.port}"`));

    const expected = { status: 206, body: 'bcde' };
    assert.deepEqual(await range(firstUrl), expected);
    assert.deepEqual(await range(secondUrl), expected);
    assert.deepEqual(await range(new URL(firstUrl.pathname, secondUrl.origin)), { status: 404, body: '' });

    first.close();
    await assert.rejects(range(firstUrl), (error) => error.cause?.code === 'ECONNREFUSED');
    assert.deepEqual(await range(secondUrl), expected);

    provider.dispose();
    await assert.rejects(range(secondUrl), (error) => error.cause?.code === 'ECONNREFUSED');
});

test('an untrusted MP4 cannot start conversion even after reporting a video error', async (t) => {
    const dir = makeTempDir('player-editor-untrusted');
    const file = path.join(dir, 'untrusted.mp4');
    fs.writeFileSync(file, 'sample');

    const provider = new PlayerEditorProvider({
        extensionUri: uri(path.join(__dirname, '..')),
        workspaceState: new Map(),
        globalState: new Map(),
    });
    t.after(() => {
        provider.dispose();
        fs.rmSync(dir, { recursive: true, force: true });
    });
    const panel = makePanel();
    await provider.resolveCustomEditor(provider.openCustomDocument(uri(file)), panel);
    await panel.ready();
    await panel.send({ type: 'action', name: 'convertVideo' });
    assert.equal(panel.posted.some(message => message.type === 'videoFallback'), false);

    await panel.send({ type: 'videoUnavailable' });
    await panel.send({ type: 'action', name: 'convertVideo' });
    const notices = panel.posted.filter(message => message.type === 'videoFallback');
    assert.equal(notices.length, 1);
    assert.equal(notices[0].state, 'offered');
    assert.equal(notices[0].action, 'trustWorkspace');
    assert.equal(panel.posted.filter(message => message.type === 'videoSrc').length, 1);
});
