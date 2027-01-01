#!/usr/bin/env node
'use strict';
/**
 * Dependency-free secret scanner for staged/tracked files on main.
 * Prints ONLY file:line [rule] length — NEVER prints matched secret values.
 * Usage: node scripts/check-secrets.mjs [--untracked]
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';

const includeUntracked = process.argv.includes('--untracked');
const args = ['ls-files', '-z', ...(includeUntracked ? ['--cached', '--others', '--exclude-standard'] : [])];
const files = execFileSync('git', args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
  .split('\0').filter(Boolean);

const RULES = [
  ['model-api-key', /\bsk-(?:or-)?[A-Za-z0-9_-]{16,}\b/],
  ['github-token', /\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/],
  ['jwt-token', /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/],
  ['slack-token', /\bxox[baprs]-[A-Za-z0-9-]{15,}\b/],
  ['aws-key', /\bAKIA[0-9A-Z]{16}\b/],
  ['assigned-secret-literal', /(?:token|secret|api[_-]?key|password|passwd|apiKey)\s*[=:]\s*["'][A-Za-z0-9_\-\/+=.]{16,}["']/i],
  ['fallback-token-literal', /\|\|\s*["'][A-Za-z0-9]{24,}["']/],
  ['bearer-literal', /Bearer\s+[A-Za-z0-9_.\-]{20,}/],
];
const PLACEHOLDERS = ['process.env', 'YOUR_', 'REPLACE', 'placeholder', 'example', 'redacted', 'xxxx', 'dummy'];
// Vendored minified open-source JS dist bundles (three.js, d3) are libraries, not secrets:
const SKIP_VENDORED = /\/vendor\/(three|d3)\.min\.js$/;

let findings = 0;
for (const f of files) {
  if (SKIP_VENDORED.test(f)) continue;
  let text;
  try { text = fs.readFileSync(f, 'utf8'); } catch { continue; }
  if (text.slice(0, 8000).includes('\0')) continue;
  const lines = text.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    for (const [name, pat] of RULES) {
      const m = line.match(pat);
      if (m && !PLACEHOLDERS.some(p => m[0].toLowerCase().includes(p.toLowerCase()))) {
        findings++;
        console.log(`${f}:${i + 1} [${name}] len=${m[0].length} (value redacted)`);
      }
    }
  }
}
console.log(`Scanned ${files.length} files — findings: ${findings}`);
process.exit(findings ? 1 : 0);
