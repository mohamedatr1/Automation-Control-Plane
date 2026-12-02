#!/usr/bin/env node
/**
 * Generate a single Markdown bundle of the source tree and documentation.
 *
 * Usage:
 *   node scripts/generate-project-bundle.mjs
 *   node scripts/generate-project-bundle.mjs --output review.md
 *   node scripts/generate-project-bundle.mjs --include-lock
 *
 * The bundle intentionally excludes dependencies, build output, runtime data,
 * caches, backups, logs, temporary files and binary images. The generated file
 * is excluded from the bundle so it is safe to run repeatedly.
 */
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const ROOT = process.cwd();
const argv = process.argv.slice(2);

function option(name, fallback) {
  const index = argv.indexOf(name);
  if (index === -1) return fallback;
  return argv[index + 1] ?? fallback;
}

const outputPath = path.resolve(ROOT, option('--output', 'all_project.md'));
const includeLock = argv.includes('--include-lock');
const maxFileBytes = Number(option('--max-file-bytes', 2 * 1024 * 1024));

const INCLUDE_ROOT_FILES = [
  'README.md',
  'FINAL_REPORT.md',
  'CHANGELOG.md',
  'CONTRIBUTING.md',
  'SECURITY.md',
  'LICENSE',
  'package.json',
  '.env.example',
  '.gitignore',
  '.gitattributes',
  'tsconfig.base.json',
  'tsconfig.server.json',
  'tsconfig.web.json',
  'tsconfig.e2e.json',
  'vite.config.ts',
  'vitest.config.ts',
  'vitest.perf.config.ts',
  'tsup.config.ts',
  'playwright.config.ts',
];

const INCLUDE_DIRECTORIES = ['src', 'tests', 'migrations', 'docs', 'scripts', '.github'];

const TEXT_EXTENSIONS = new Set([
  '.ts',
  '.tsx',
  '.js',
  '.mjs',
  '.cjs',
  '.json',
  '.sql',
  '.md',
  '.css',
  '.html',
  '.yml',
  '.yaml',
  '.txt',
  '.env',
  '.example',
]);

const SKIP_PATH_PARTS = new Set([
  'node_modules',
  'dist',
  'data',
  'backups',
  'archives',
  'coverage',
  'test-results',
  'playwright-report',
  '.git',
  '.vite',
  '.tmp',
  '.cache',
]);

const languageByExtension = {
  '.ts': 'ts',
  '.tsx': 'tsx',
  '.js': 'js',
  '.mjs': 'js',
  '.cjs': 'js',
  '.json': 'json',
  '.sql': 'sql',
  '.md': 'md',
  '.css': 'css',
  '.html': 'html',
  '.yml': 'yaml',
  '.yaml': 'yaml',
  '.txt': 'text',
};

function shouldSkip(filePath) {
  const relative = path.relative(ROOT, filePath);
  if (path.resolve(filePath) === outputPath) return true;
  if (relative.split(path.sep).some((part) => SKIP_PATH_PARTS.has(part))) return true;
  const base = path.basename(filePath);
  if (base === '.env' || base.endsWith('.log') || base.endsWith('.pid')) return true;
  return false;
}

function collectFiles() {
  const files = new Set();

  for (const name of INCLUDE_ROOT_FILES) {
    const full = path.join(ROOT, name);
    if (fs.existsSync(full) && fs.statSync(full).isFile()) files.add(full);
  }
  if (includeLock) {
    const lock = path.join(ROOT, 'package-lock.json');
    if (fs.existsSync(lock)) files.add(lock);
  }

  function walk(dir) {
    if (!fs.existsSync(dir)) return;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (shouldSkip(full)) continue;
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        walk(full);
        continue;
      }
      if (!entry.isFile()) continue;
      const extension = path.extname(entry.name).toLowerCase();
      // Docs may contain screenshots; they are not useful in a text bundle.
      if (!TEXT_EXTENSIONS.has(extension) && entry.name !== '.gitignore' && entry.name !== '.gitattributes') {
        continue;
      }
      files.add(full);
    }
  }

  for (const dir of INCLUDE_DIRECTORIES) walk(path.join(ROOT, dir));
  return [...files].sort((a, b) => a.localeCompare(b));
}

function isBinary(buffer) {
  const sample = buffer.subarray(0, Math.min(buffer.length, 8000));
  return sample.includes(0);
}

function fenceFor(content) {
  const runs = content.match(/`+/g) ?? [];
  const longest = runs.reduce((max, run) => Math.max(max, run.length), 0);
  return '`'.repeat(Math.max(3, longest + 1));
}

function gitInfo() {
  try {
    const commit = execFileSync('git', ['rev-parse', '--short', 'HEAD'], {
      cwd: ROOT,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    let dirty = false;
    try {
      dirty =
        execFileSync('git', ['status', '--porcelain'], {
          cwd: ROOT,
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'ignore'],
        }).trim().length > 0;
    } catch {
      /* ignore */
    }
    return { commit, dirty };
  } catch {
    return { commit: null, dirty: null };
  }
}

const files = collectFiles();
const entries = [];
const skipped = [];

for (const file of files) {
  const stat = fs.statSync(file);
  if (stat.size > maxFileBytes) {
    skipped.push({ file, reason: `larger than ${maxFileBytes} bytes` });
    continue;
  }
  const buffer = fs.readFileSync(file);
  if (isBinary(buffer)) {
    skipped.push({ file, reason: 'binary' });
    continue;
  }
  const content = buffer.toString('utf8');
  entries.push({
    path: path.relative(ROOT, file).split(path.sep).join('/'),
    content: content.endsWith('\n') ? content : `${content}\n`,
    bytes: stat.size,
    lines: content.split(/\r\n|\r|\n/).length,
  });
}

const git = gitInfo();
const totalBytes = entries.reduce((sum, entry) => sum + entry.bytes, 0);
const totalLines = entries.reduce((sum, entry) => sum + entry.lines, 0);
const longestPath = Math.max(...entries.map((entry) => entry.path.length), 0);

const lines = [];
lines.push('# Automation Control Plane — Complete Source and Documentation Bundle');
lines.push('');
lines.push('> This file was generated from the repository. It is a review and LLM-context');
lines.push('> artifact, not the canonical source tree. Do not edit generated content here.');
lines.push('');
lines.push(`- Generated: ${new Date().toISOString()}`);
lines.push(`- Git commit: ${git.commit ?? 'not available'}${git.dirty ? ' (working tree has uncommitted changes)' : ''}`);
lines.push(`- Included files: ${entries.length}`);
lines.push(`- Source lines: ${totalLines.toLocaleString('en-US')}`);
lines.push(`- Text bytes: ${totalBytes.toLocaleString('en-US')}`);
lines.push(`- Output: \`${path.relative(ROOT, outputPath).split(path.sep).join('/')}\``);
lines.push('');
lines.push('## Bundle policy');
lines.push('');
lines.push('Included: application source, tests, migrations, documentation, project configuration,');
lines.push('CI workflows, contributor/security files and operational scripts.');
lines.push('');
lines.push('Excluded: `node_modules`, build output, runtime databases, backups, archives, coverage,');
lines.push('test artifacts, caches, `.env`, logs, PIDs, temporary files and binary images.');
lines.push(includeLock ? '`package-lock.json` is included because `--include-lock` was set.' : '`package-lock.json` is excluded by default; pass `--include-lock` to include it.');
if (skipped.length > 0) {
  lines.push('');
  lines.push('Skipped files:');
  for (const item of skipped) {
    lines.push(`- \`${path.relative(ROOT, item.file).split(path.sep).join('/')}\` — ${item.reason}`);
  }
}
lines.push('');
lines.push('## Contents');
lines.push('');
for (const entry of entries) {
  lines.push(`- \`${entry.path}\`${' '.repeat(Math.max(1, longestPath - entry.path.length + 2))}(${entry.lines} lines)`);
}
lines.push('');
lines.push('---');
lines.push('');

for (const entry of entries) {
  const extension = path.extname(entry.path).toLowerCase();
  const language = languageByExtension[extension] ?? 'text';
  const fence = fenceFor(entry.content);
  lines.push(`## File: \`${entry.path}\``);
  lines.push('');
  lines.push(`*${entry.lines} lines · ${entry.bytes.toLocaleString('en-US')} bytes*`);
  lines.push('');
  lines.push(`${fence}${language}`);
  lines.push(entry.content.replace(/\n$/, ''));
  lines.push(fence);
  lines.push('');
}

fs.mkdirSync(path.dirname(outputPath), { recursive: true });
fs.writeFileSync(outputPath, `${lines.join('\n')}\n`, 'utf8');

const outputBytes = fs.statSync(outputPath).size;
console.log(`Generated ${path.relative(ROOT, outputPath)}`);
console.log(`  files:   ${entries.length}`);
console.log(`  lines:   ${totalLines.toLocaleString('en-US')}`);
console.log(`  source:  ${(totalBytes / 1024).toFixed(1)} KB`);
console.log(`  output:  ${(outputBytes / 1024).toFixed(1)} KB`);
console.log(`  skipped: ${skipped.length}`);
