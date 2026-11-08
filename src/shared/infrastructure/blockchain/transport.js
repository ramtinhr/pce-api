import { httpError } from '../../domain/errors.js';
const nextRequestAt = new Map();

// Preserve large base-unit integers and decimal UTXO values before JSON parsing.
export function parseExactJson(body) {
  return JSON.parse(body.replace(/"(?:\\.|[^"\\])*"|(-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)/g, (token, number) => number ? JSON.stringify(number) : token));
}
export async function nodeRequest(node, path, body) {
  const target = new URL(node.url.replace(/\/$/, '') + path);
  if (target.protocol !== 'https:' && !(target.protocol === 'http:' && ['localhost','127.0.0.1','[::1]'].includes(target.hostname))) throw httpError(503, 'node must use HTTPS or local HTTP');
  if (node.minRequestIntervalMs) {
    const scheduled = Math.max(Date.now(),nextRequestAt.get(target.origin) ?? 0);
    if (node.deadlineAt && scheduled >= node.deadlineAt) throw httpError(503,'public node rate limit busy; retry later');
    nextRequestAt.set(target.origin,scheduled+node.minRequestIntervalMs);
    const delay = scheduled-Date.now();
    if (delay > 0) await new Promise(resolve => setTimeout(resolve,delay));
  }
  if (node.deadlineAt && Date.now() >= node.deadlineAt) throw httpError(503, 'blockchain verification timed out');
  try {
    const response = await fetch(target, {
      method: body === undefined ? 'GET' : 'POST', redirect: 'error',
      headers: { 'content-type': 'application/json', ...node.headers },
      body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(Math.max(1, Math.min(10000, (node.deadlineAt ?? Date.now()+10000)-Date.now()))),
    });
    if (!response.ok) throw new Error();
    let text = '';
    for await (const chunk of response.body) {
      text += Buffer.from(chunk).toString('utf8');
      if (text.length > 4 * 1024 * 1024) throw new Error();
    }
    return parseExactJson(text);
  } catch { throw httpError(503, 'blockchain node unavailable or invalid response'); }
}
export async function rpc(node, method, params = []) {
  const response = await nodeRequest(node, '', { jsonrpc: '2.0', id: 1, method, params });
  if (response.error || response.result === undefined) throw httpError(503, 'blockchain RPC request failed');
  return response.result;
}
export function integer(value) {
  const n = Number(value);
  if (value === null || value === undefined || !Number.isSafeInteger(n) || n < 0) throw httpError(422, 'invalid blockchain integer');
  return n;
}
export function requireChain(condition) {
  if (!condition) throw httpError(422, 'transaction failed, wrong network, or inconsistent blockchain evidence');
}
export function pending() { throw httpError(409, 'transaction not found or not sufficiently confirmed; retry verification later'); }
