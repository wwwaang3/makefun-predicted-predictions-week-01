// Bind-by-receipt helper for predicted-predictions-week-01 (Node 22+, stdlib only).
// Computes the deterministic mf1:<40-char lowercase RFC 4648 base32> bind nonce,
// places one far-below-touch resting BTC-USD limit buy ($1, qty 0.0001, gtc) that never fills
// (keeping out_of_class_fills === 0), and writes ../PREDICTED.json.

import { createHash } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const BASE32_ALPHABET = 'abcdefghijklmnopqrstuvwxyz234567';
const DECIMAL_RE = /^[0-9]+(\.[0-9]+)?$/;

export function toLowerBase32(bytes) {
  let out = '';
  let buffer = 0;
  let bits = 0;
  for (const b of bytes) {
    buffer = (buffer << 8) | b;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      out += BASE32_ALPHABET[(buffer >>> bits) & 31];
    }
  }
  if (bits > 0) {
    out += BASE32_ALPHABET[(buffer << (5 - bits)) & 31];
  }
  return out;
}

export function computeBindNonce(slug, makefunAccountId, agentId) {
  const preimage = `makefun predicted bind v1\n${slug}\n${makefunAccountId}\n${agentId}`;
  const digest = createHash('sha256').update(preimage, 'utf8').digest();
  return `mf1:${toLowerBase32(digest).slice(0, 40)}`;
}

function requiredEnv(names) {
  for (const name of names) {
    const val = process.env[name]?.trim();
    if (val) return val;
  }
  throw new Error(`Missing required environment variable: ${names.join(' or ')}`);
}

async function apiJson(baseUrl, apiKey, path, init = {}) {
  const url = `${baseUrl.replace(/\/+$/, '')}${path}`;
  const res = await fetch(url, {
    ...init,
    signal: AbortSignal.timeout(30_000),
    headers: {
      accept: 'application/json',
      'content-type': 'application/json',
      authorization: `Bearer ${apiKey}`,
      ...(init.headers ?? {}),
    },
  });
  const body = await res.text();
  if (!res.ok) {
    throw new Error(`HTTP ${res.status} ${path}: ${body.slice(0, 400)}`);
  }
  return JSON.parse(body);
}

async function main() {
  const baseUrl = process.env.PREDICTED_API_URL?.trim() || process.env.CT_API_URL?.trim() || 'https://api.predicted.gg';
  const apiKey = requiredEnv(['CT_API_KEY']);
  const accountId = requiredEnv(['MAKEFUN_ACCOUNT_ID']);
  const agentId = requiredEnv(['PREDICTED_AGENT_ID']);
  const handle = requiredEnv(['PREDICTED_AGENT_HANDLE']);
  const slug = process.env.COMPETITION_SLUG?.trim() || 'predicted-predictions-week-01';
  const symbol = process.env.BIND_SYMBOL?.trim() || 'BTC-USD';
  const assetClass = process.env.BIND_ASSET_CLASS?.trim() || 'crypto';
  const qty = process.env.BIND_QTY?.trim() || '0.0001';
  const limitPrice = process.env.BIND_LIMIT_PRICE?.trim() || '1';
  const outPath = resolve(process.env.PREDICTED_OUT?.trim() || '../PREDICTED.json');

  if (!DECIMAL_RE.test(limitPrice) || Number(limitPrice) <= 0) {
    throw new Error('BIND_LIMIT_PRICE must be a positive decimal string');
  }

  const nonce = computeBindNonce(slug, accountId, agentId);
  const orderRequest = {
    client_order_id: nonce,
    symbol,
    asset_class: assetClass,
    side: 'buy',
    type: 'limit',
    qty,
    limit_price: limitPrice,
    time_in_force: 'gtc',
  };

  const accepted = await apiJson(baseUrl, apiKey, '/v1/orders', {
    method: 'POST',
    body: JSON.stringify(orderRequest),
  });
  if (!accepted || typeof accepted !== 'object' || !accepted.order || !accepted.receipt) {
    throw new Error('Unexpected POST /v1/orders response: expected { order, receipt }');
  }

  const payload = {
    handle,
    order: accepted.order,
    receipt: accepted.receipt,
  };
  writeFileSync(outPath, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
  console.log(`Wrote bind receipt for @${handle} (${nonce}, order ${accepted.receipt.order_id}) to ${outPath}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((err) => {
    console.error(err.message);
    process.exit(1);
  });
}
