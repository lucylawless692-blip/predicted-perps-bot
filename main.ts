// Sandbox entrypoint for predicted-perps-week-01 (Node 22, standard library only).
//
// The scored artefact is the bind receipt: this program copies PREDICTED.json
// from the repository mount (/bot) into the output directory (/output) and
// exits. The live trading bot (node/bot.mjs) runs on the entrant's own
// machine during the race window; nothing here trades, and the sandbox has
// no network and no secrets.

import { chmodSync, copyFileSync, existsSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const BOT_DIR = process.env.MAKEFUN_BOT_DIR ?? '/bot';
const OUTPUT_DIR = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

// Candidate locations for the bind file, most specific first: the sandbox
// mount, then beside this script, then the working directory. The fallbacks
// make the same file runnable locally for a smoke test.
function candidateSources() {
  const here = dirname(fileURLToPath(import.meta.url));
  return [
    join(BOT_DIR, 'PREDICTED.json'),
    join(here, 'PREDICTED.json'),
    join(process.cwd(), 'PREDICTED.json'),
  ];
}

const source = candidateSources().find((path) => existsSync(path));
if (!source) {
  console.error('PREDICTED.json not found in /bot, beside main.ts, or in the working directory');
  process.exit(1);
}

mkdirSync(OUTPUT_DIR, { recursive: true });
const destination = join(OUTPUT_DIR, 'PREDICTED.json');
// Byte-for-byte copy: the receipt signature covers the file as committed.
copyFileSync(source, destination);
chmodSync(destination, 0o644);
console.log(`copied ${source} -> ${destination}`);
process.exit(0);
