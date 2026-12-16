#!/usr/bin/env node
/*
 * Builds the tool server and the Claude step hook as bundles of their own beside `dist/index.js`, so the processes a
 * model call starts load only the code they run. Runs after `ncc build src/index.ts`, which deletes the JavaScript in
 * `dist/` first. The bundles sit in `dist/` itself, so `../package.json` and `../rules` resolve as they do for
 * `dist/index.js`. `dist/index.js` runs both helpers too, so its `licenses.txt` already covers their dependencies.
 */

const fs = require('fs');
const path = require('path');
const ncc = require('@vercel/ncc');

const repoRoot = path.resolve(__dirname, '..');

/** Each helper bundle's file in `dist/`, with its entry point. */
const HELPERS = {
  'mcp-server.js': 'src/mcp-server-main.ts',
  'step-hook.js': 'src/step-hook-main.ts',
};

/** Writes `source` to `file`, and refuses to replace a different file another bundle wrote there. */
function writeShared(file, source) {
  if (fs.existsSync(file) && !fs.readFileSync(file).equals(Buffer.from(source))) {
    throw new Error(`${path.basename(file)} differs from the one dist/ already holds`);
  }
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, source);
}

async function buildHelpers(dist) {
  for (const [filename, entry] of Object.entries(HELPERS)) {
    const { code, map, assets } = await ncc(path.join(repoRoot, entry), { filename, sourceMap: true, quiet: true });
    fs.writeFileSync(path.join(dist, filename), code);
    fs.writeFileSync(path.join(dist, `${filename}.map`), map);
    for (const [name, asset] of Object.entries(assets)) writeShared(path.join(dist, name), asset.source);
    console.log(`${Math.round(code.length / 1024)}kB  dist/${filename}`);
  }
}

if (require.main === module) {
  buildHelpers(path.join(repoRoot, 'dist')).catch((error) => {
    console.error(error);
    process.exit(1);
  });
}

module.exports = { HELPERS };
