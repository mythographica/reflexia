'use strict';
const { execFile } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const IMAGE_EXT_BY_MIME = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/gif': 'gif',
  'image/webp': 'webp',
};

function sniffImageMime(buf) {
  if (!buf || buf.length < 12) return null;
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47 && buf[4] === 0x0d && buf[5] === 0x0a) return 'image/png';
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg';
  if (buf.slice(0, 4).toString('ascii') === 'GIF8') return 'image/gif';
  if (buf.slice(0, 4).toString('ascii') === 'RIFF' && buf.slice(8, 12).toString('ascii') === 'WEBP') return 'image/webp';
  return null;
}

// Promise execFile wrapper returning Buffer stdout (binary-safe, never shell-interpreted — no injection risk):
function defaultRun(cmd, args, timeoutMs = 5000) {
  return new Promise((resolve) => {
    execFile(cmd, args, { encoding: 'buffer', timeout: timeoutMs, maxBuffer: 60 * 1024 * 1024, windowsHide: true }, (err, stdout, stderr) => {
      resolve({
        ok: !err,
        code: err && typeof err.code === 'number' ? err.code : (err ? (err.code === 'ENOENT' ? 'ENOENT' : 1) : 0),
        stdout: Buffer.isBuffer(stdout) ? stdout : Buffer.from(stdout || ''),
        stderr: Buffer.isBuffer(stderr) ? stderr.toString('utf8') : String(stderr || ''),
      });
    });
  });
}

function buildAttachment(buffer, mimeType, filePath) {
  const ext = IMAGE_EXT_BY_MIME[mimeType] || 'png';
  const dataUrl = 'data:' + mimeType + ';base64,' + buffer.toString('base64');
  return {
    name: filePath ? path.basename(filePath) : ('clipboard-image.' + ext),
    path: filePath || null,
    mimeType,
    bytes: buffer.length,
    dataUrl,
  };
}

/**
 * Read OS clipboard: prefer image (PNG) when clipboard holds an image, else text.
 * - Wayland: wl-paste
 * - X11: xclip (or xsel for text fallback)
 * Pure execFile calls — never shell strings. Never logs or returns binary data in error strings.
 */
async function readClipboard(options = {}) {
  const run = options.run || defaultRun;
  const env = options.env || process.env;
  const isWayland = Boolean(env.WAYLAND_DISPLAY) || env.XDG_SESSION_TYPE === 'wayland';
  const hasDisplay = Boolean(env.DISPLAY) || isWayland;

  if (!hasDisplay) {
    return { ok: false, error: 'No graphical session (DISPLAY / WAYLAND_DISPLAY unset) — use /image <file.png> instead' };
  }

  const tryImage = async (cmd, args) => {
    try {
      const r = await run(cmd, args, 5000);
      if (r.ok && r.stdout && r.stdout.length > 8) {
        const mime = sniffImageMime(r.stdout);
        if (mime) return buildAttachment(r.stdout, mime, null);
      }
    } catch (_) {}
    return null;
  };

  if (isWayland) {
    const img = await tryImage('wl-paste', ['--no-newline', '--type', 'image/png']);
    if (img) return { ok: true, kind: 'image', image: img };
  } else {
    const img = await tryImage('xclip', ['-selection', 'clipboard', '-t', 'image/png', '-o']);
    if (img) return { ok: true, kind: 'image', image: img };
  }

  // No image — try text clipboard (useful for Ctrl+V text paste when image not present):
  const textCandidates = isWayland
    ? [['wl-paste', ['--no-newline']], ['xclip', ['-selection', 'clipboard', '-o']]]
    : [['xclip', ['-selection', 'clipboard', '-o']], ['xsel', ['--clipboard', '--output']]];
  for (const [cmd, args] of textCandidates) {
    try {
      const r = await run(cmd, args, 3000);
      if (r.ok) {
        const text = r.stdout.toString('utf8').replace(/\r\n?/g, '\n');
        if (text.trim()) return { ok: true, kind: 'text', text };
      }
    } catch (_) {}
  }

  return {
    ok: false,
    error: isWayland
      ? 'No image/text readable on Wayland clipboard (install wl-clipboard) or use /image <path>'
      : 'No image/text readable via xclip/xsel on X11 clipboard or use /image <path>',
  };
}

function loadImageFile(filePath, options = {}) {
  const maxBytes = options.maxBytes || 25 * 1024 * 1024;
  const p = path.resolve(String(filePath || '').trim());
  if (!filePath || !String(filePath).trim()) return { ok: false, error: 'Usage: /image <path-to-image.png|jpg|webp|gif>' };
  let st;
  try { st = fs.statSync(p); } catch (e) { return { ok: false, error: 'Cannot read file: ' + e.message }; }
  if (!st.isFile()) return { ok: false, error: 'Not a regular file: ' + p };
  if (st.size > maxBytes) return { ok: false, error: 'Image too large (' + st.size + ' bytes, max ' + maxBytes + ')' };
  const buf = fs.readFileSync(p);
  let mime = sniffImageMime(buf);
  if (!mime) {
    const ext = path.extname(p).toLowerCase();
    const byExt = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp' };
    mime = byExt[ext] || null;
  }
  if (!mime) return { ok: false, error: 'Unsupported image format (need PNG/JPEG/GIF/WebP magic bytes or extension): ' + p };
  return { ok: true, image: buildAttachment(buf, mime, p) };
}

module.exports = { readClipboard, loadImageFile, sniffImageMime, buildAttachment, IMAGE_EXT_BY_MIME };
