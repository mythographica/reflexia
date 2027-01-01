'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { PassThrough, Writable } = require('node:stream');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createApp } = require('../src/app');
const { readClipboard, loadImageFile, sniffImageMime } = require('../src/clipboard');

function makePngBytes(tag = 1) {
  // Minimal PNG signature + IHDR width/height header bytes (sufficient for sniffImageMime/loadImageFile contract):
  const buf = Buffer.alloc(32);
  buf.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
  buf.writeUInt32BE(13, 8);
  buf.write('IHDR', 12, 'ascii');
  buf.writeUInt32BE(16 + tag, 16);
  buf.writeUInt32BE(16 + tag, 20);
  return buf;
}
const PNG1 = makePngBytes(1);
const PNG_DATA_URL = 'data:image/png;base64,' + PNG1.toString('base64');

function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }
async function waitFor(cond, timeoutMs = 4000, label = 'condition') {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    if (cond()) return;
    await sleep(15);
  }
  throw new Error('Timed out waiting for ' + label);
}

// Lightweight ANSI sink that ignores SGR and cursor commands safely (asserts no crash; state checked via tui getters):
function sink() {
  let raw = '';
  const w = new Writable({ write(c, e, cb) { raw += c.toString('utf8'); cb(); } });
  w.isTTY = true;
  w.columns = 120;
  w.text = () => raw;
  return w;
}

test('readClipboard picks X11 PNG image, falls back to text, and supports Wayland wl-paste', async () => {
  const calls = [];
  const fakeRunImage = async (cmd, args) => {
    calls.push({ cmd, args });
    if (args.includes('image/png')) return { ok: true, code: 0, stdout: PNG1, stderr: '' };
    return { ok: false, code: 1, stdout: Buffer.alloc(0), stderr: '' };
  };
  const r1 = await readClipboard({ run: fakeRunImage, env: { DISPLAY: ':0', XDG_SESSION_TYPE: 'x11' } });
  assert.equal(r1.ok, true);
  assert.equal(r1.kind, 'image');
  assert.equal(r1.image.mimeType, 'image/png');
  assert.equal(sniffImageMime(PNG1), 'image/png');

  const fakeRunText = async (cmd, args) => {
    if (args.includes('image/png')) return { ok: false, code: 1, stdout: Buffer.alloc(0), stderr: '' };
    return { ok: true, code: 0, stdout: Buffer.from('hello clipboard\n', 'utf8'), stderr: '' };
  };
  const r2 = await readClipboard({ run: fakeRunText, env: { DISPLAY: ':0' } });
  assert.equal(r2.kind, 'text');
  assert.equal(r2.text, 'hello clipboard\n');

  const r3 = await readClipboard({
    run: async (cmd) => cmd === 'wl-paste' ? { ok: true, code: 0, stdout: PNG1, stderr: '' } : { ok: false, code: 127, stdout: Buffer.alloc(0), stderr: '' },
    env: { WAYLAND_DISPLAY: 'wayland-1', XDG_SESSION_TYPE: 'wayland' },
  });
  assert.equal(r3.ok, true);
  assert.equal(r3.kind, 'image');

  const r4 = await readClipboard({ run: fakeRunText, env: {} });
  assert.equal(r4.ok, false, 'headless without DISPLAY returns clear error');

  assert.ok(loadImageFile('nonexistent.png').ok === false);
});

test('TTY editor supports Ctrl+J/Alt+Enter newlines, bracketed paste as one draft, Ctrl+V image & text clipboard, multimodal content blocks and image pruning', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'reflexia-ml-img-'));
  const imgFile = path.join(dir, 'sample.png');
  fs.writeFileSync(imgFile, PNG1);

  const input = new PassThrough();
  input.isTTY = true;
  input.columns = 120;
  input.setRawMode = () => input;
  const out = sink();

  const clipResponses = [
    { ok: true, kind: 'image', image: { mimeType: 'image/png', dataUrl: PNG_DATA_URL, bytes: PNG1.length, path: null, name: 'clipboard-image.png' } },
    { ok: true, kind: 'text', text: 'clipboard text paste' },
  ];
  let clipIdx = 0;
  const clipboardReader = async () => clipResponses[clipIdx++] || { ok: false, error: 'empty mock' };

  const modelCalls = [];
  const modelClient = {
    url: 'mock://vision', model: 'mock-vision',
    async complete({ messages }) {
      modelCalls.push(JSON.parse(JSON.stringify(messages)));
      return { content: 'mock answer ' + modelCalls.length, toolCalls: [], finishReason: 'stop', usage: null };
    },
  };

  const app = await createApp({
    headless: false, input, output: out,
    exitOnQuit: false, mcpPort: 0, stateDir: path.join(dir, 'state'),
    modelClient, clipboardReader, apiKey: 'dummy-key', brain3dRefreshIntervalMs: 600000,
  });
  t.after(async () => { input.end(); await app.close(); fs.rmSync(dir, { recursive: true, force: true }); });

  const lastUser = (callIdx) => modelCalls[callIdx].filter(m => m.role === 'user').slice(-1)[0].content;

  // 1. Ctrl+J (\n byte) inserts newline without submitting; Enter (\r) submits whole multi-line draft:
  input.write('first line\nsecond line');
  await sleep(30);
  assert.deepEqual(app.tui.draftLines, ['first line', 'second line']);
  assert.equal(modelCalls.length, 0, 'Ctrl+J newline did not submit turn');
  input.write('\r');
  await waitFor(() => modelCalls.length === 1, 4000, 'turn 1 completed');
  assert.equal(lastUser(0), 'first line\nsecond line');

  // 2. Alt+Enter (\x1b\r) inserts newline:
  input.write('alpha\x1b\rbeta');
  await sleep(30);
  assert.deepEqual(app.tui.draftLines, ['alpha', 'beta']);
  input.write('\r');
  await waitFor(() => modelCalls.length === 2, 4000, 'turn 2 completed');
  assert.equal(lastUser(1), 'alpha\nbeta');

  // 3. Bracketed multi-line paste never emits premature submissions:
  input.write('\x1b[200~pasted 1\npasted 2\npasted 3\x1b[201~');
  await sleep(80);
  assert.equal(modelCalls.length, 2, 'pasted newlines did NOT trigger extra model turns');
  assert.deepEqual(app.tui.draftLines, ['pasted 1', 'pasted 2', 'pasted 3']);
  input.write('\r');
  await waitFor(() => modelCalls.length === 3, 4000, 'turn 3 completed');
  assert.equal(lastUser(2), 'pasted 1\npasted 2\npasted 3');

  // 4. Ctrl+V (0x16) image clipboard -> [Image #1] placeholder + multimodal image_url on submit:
  input.write('\x16');
  await waitFor(() => app.tui.pendingImages.length === 1, 4000, 'Ctrl+V attached pending image');
  assert.ok(app.tui.draftLines.join('\n').includes('[Image #1]'));
  const savedPath = app.tui.pendingImages[0].path;
  assert.ok(savedPath && fs.existsSync(savedPath), 'pasted image saved to disk');
  input.write('what is this?');
  await sleep(20);
  input.write('\r');
  await waitFor(() => modelCalls.length === 4, 4000, 'turn 4 completed');
  const u4 = lastUser(3);
  assert.ok(Array.isArray(u4), 'image turn sent multimodal content array');
  assert.ok(u4.some(b => b.type === 'image_url' && b.image_url.url === PNG_DATA_URL));
  assert.ok(u4.some(b => b.type === 'text' && b.text.includes('what is this?')));

  // 5. Ctrl+V when clipboard holds text inserts text (no image attached):
  input.write('\x16');
  await waitFor(() => app.tui.draftLines.join('\n').includes('clipboard text paste'), 4000, 'Ctrl+V text pasted');
  assert.equal(app.tui.pendingImages.length, 0);
  input.write('\r');
  await waitFor(() => modelCalls.length === 5, 4000, 'turn 5 completed');
  assert.equal(lastUser(4), 'clipboard text paste');

  // 6. /image <file> command via TUI attachImageFile:
  const r = app.tui.attachImageFile(imgFile);
  assert.equal(r.ok, true);
  assert.ok(r.label.includes('Image #'));

  // 7. Image pruning keeps only last 2 image-bearing user messages with image_url blocks:
  const mkImg = (n) => [{ mimeType: 'image/png', dataUrl: 'data:image/png;base64,AAA' + n, path: 'x' + n }];
  await app.runUserText('img turn A', false, mkImg(1));
  await app.runUserText('img turn B', false, mkImg(2));
  await app.runUserText('img turn C', false, mkImg(3));
  const lastCallMsgs = modelCalls[modelCalls.length - 1].filter(m => m.role === 'user');
  const withImgUrls = lastCallMsgs.map(m => Array.isArray(m.content) ? m.content.filter(b => b.type === 'image_url').length : 0).filter(n => n > 0);
  assert.deepEqual(withImgUrls, [1, 1], 'only most recent 2 image turns still carry image_url blocks to model');
  const prunedPlaceholders = JSON.stringify(modelCalls[modelCalls.length - 1]).includes('earlier image omitted');
  assert.equal(prunedPlaceholders, true, 'older image blocks replaced by text placeholder');

  // 8. Clipboard empty/error path prints hint above draft without throwing (covers writeLineTty clipboard branch):
  input.write('\x16');
  await waitFor(() => out.text().includes('empty mock'), 3000, 'clipboard error hint line rendered via writeLineTty');

  void out;
});
