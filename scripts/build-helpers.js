#!/usr/bin/env node
/*
 * Builds the review helpers as bundles of their own beside `dist/index.js`, so the processes a
 * model call starts load only the code they run. Runs after `ncc build src/index.ts`, which deletes the JavaScript in
 * `dist/` first. The bundles sit in `dist/` itself, so `../package.json` and `../rules` resolve as they do for
 * `dist/index.js`. The main build includes the dependencies these helpers use and their licenses.
 */

const { execFileSync } = require('child_process');
const fs = require('fs');
const path = require('path');
const ncc = require('@vercel/ncc');

const repoRoot = path.resolve(__dirname, '..');

/** Each helper bundle's file in `dist/`, with its entry point. */
const HELPERS = {
  'mcp-server.js': 'src/mcp-server-main.ts',
  'step-hook.js': 'src/step-hook-main.ts',
  'search-worker.js': 'src/search-worker-main.ts',
  'symbol-worker.js': 'src/symbol-worker-main.ts',
  'tool-broker.js': 'src/tool-broker-main.ts',
  'glob-filter.js': 'src/glob-filter-main.ts',
};

/** Writes `source` to `file`, and refuses to replace a different file another bundle wrote there. */
function writeShared(file, source) {
  if (fs.existsSync(file) && !fs.readFileSync(file).equals(Buffer.from(source))) {
    throw new Error(`${path.basename(file)} differs from the one dist/ already holds`);
  }
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, source);
}

async function buildHelper(filename) {
  const dist = path.join(repoRoot, 'dist');
  const entry = HELPERS[filename];
  if (filename === 'tool-broker.js') fs.copyFileSync(path.join(repoRoot, 'src/tool-relay.c'), path.join(dist, 'tool-relay.c'));
  // The main build type-checks the project. Each helper needs only its own emit.
  const { code, map, assets } = await ncc(path.join(repoRoot, entry), { filename, sourceMap: true, quiet: true, transpileOnly: true });
  fs.writeFileSync(path.join(dist, filename), code);
  fs.writeFileSync(path.join(dist, `${filename}.map`), map);
  for (const [name, asset] of Object.entries(assets)) writeShared(path.join(dist, name), asset.source);
  console.log(`${Math.round(code.length / 1024)}kB  dist/${filename}`);
}

if (Object.hasOwn(HELPERS, process.argv[2])) {
  buildHelper(process.argv[2]).catch(error => {
    console.error(error);
    process.exit(1);
  });
} else {
  // ncc retains the compiler between builds. Release it before starting the next helper.
  for (const filename of Object.keys(HELPERS)) execFileSync(process.execPath, [__filename, filename], { stdio: 'inherit' });
}
