// Sandbox entrypoint for predicted-predictions-week-01 (program/v1, Node 22+, stdlib only).
// Copies PREDICTED.json from the repository root (/bot) to /output/PREDICTED.json.
// Live trading runs externally via node/bot.mjs; the grading sandbox has no network and env_secrets: false.

import { copyFileSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const BOT_DIR = process.env.MAKEFUN_BOT_DIR ?? '/bot';
const OUTPUT_DIR = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
const SRC = join(BOT_DIR, 'PREDICTED.json');
const DST = join(OUTPUT_DIR, 'PREDICTED.json');

mkdirSync(OUTPUT_DIR, { recursive: true });
try {
  // Validate JSON structure before copying so broken receipts fail fast.
  const raw = readFileSync(SRC, 'utf8');
  const parsed = JSON.parse(raw);
  if (!parsed || typeof parsed !== 'object' || !parsed.order || !parsed.receipt) {
    throw new Error('PREDICTED.json must contain order and receipt objects');
  }
  copyFileSync(SRC, DST);
} catch (err) {
  console.error(`PREDICTED.json could not be copied from ${BOT_DIR}: ${(err as Error).message}`);
  process.exit(1);
}
