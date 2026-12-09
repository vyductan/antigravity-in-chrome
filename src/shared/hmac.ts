const encoder = new TextEncoder();

function toHex(bytes: ArrayBuffer | Uint8Array): string {
  const view = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let out = '';
  for (let i = 0; i < view.length; i++) {
    out += view[i].toString(16).padStart(2, '0');
  }
  return out;
}

export function randomNonceHex(byteLength = 16): string {
  const buf = new Uint8Array(byteLength);
  globalThis.crypto.getRandomValues(buf);
  return toHex(buf);
}

export async function sha256Hex(input: string): Promise<string> {
  const digest = await globalThis.crypto.subtle.digest('SHA-256', encoder.encode(input));
  return toHex(digest);
}

export async function hmacSha256Hex(secret: string, message: string): Promise<string> {
  const key = await globalThis.crypto.subtle.importKey(
    'raw',
    encoder.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const sig = await globalThis.crypto.subtle.sign('HMAC', key, encoder.encode(message));
  return toHex(sig);
}

export function timingSafeEqualHex(a: string, b: string): boolean {
  const normA = a.trim().toLowerCase();
  const normB = b.trim().toLowerCase();
  if (normA.length === 0 || normA.length !== normB.length) {
    return false;
  }
  let diff = 0;
  for (let i = 0; i < normA.length; i++) {
    diff |= normA.charCodeAt(i) ^ normB.charCodeAt(i);
  }
  return diff === 0;
}

export function buildAuthCanonical(parts: {
  method: string;
  path: string;
  ts: string;
  nonce: string;
  bodyHash: string;
}): string {
  return JSON.stringify([
    parts.method.toUpperCase(),
    parts.path,
    parts.ts,
    parts.nonce,
    parts.bodyHash.toLowerCase()
  ]);
}

export async function signRequestHeaders(
  secret: string,
  method: string,
  requestPath: string,
  body = ''
): Promise<{ 'x-agy-ts': string; 'x-agy-nonce': string; 'x-agy-sig': string }> {
  const ts = String(Date.now());
  const nonce = randomNonceHex(16);
  const bodyHash = await sha256Hex(body);
  const canonical = buildAuthCanonical({
    method,
    path: requestPath,
    ts,
    nonce,
    bodyHash
  });
  const sig = await hmacSha256Hex(secret, canonical);
  return {
    'x-agy-ts': ts,
    'x-agy-nonce': nonce,
    'x-agy-sig': sig
  };
}

export async function signWsConnectQuery(
  secret: string,
  params: {
    role: 'extension' | 'mcp';
    profileId: string;
    ts: string;
    nonce: string;
  }
): Promise<string> {
  const canonical = JSON.stringify([
    'WS',
    params.role,
    params.profileId,
    params.ts,
    params.nonce
  ]);
  return hmacSha256Hex(secret, canonical);
}

export function verifyTimestampWindow(
  tsRaw: string,
  maxSkewMs = 30_000,
  nowMs = Date.now()
): boolean {
  if (!/^\d+$/.test(tsRaw.trim())) {
    return false;
  }
  const ts = Number(tsRaw.trim());
  if (!Number.isSafeInteger(ts) || ts <= 0) {
    return false;
  }
  return Math.abs(nowMs - ts) <= maxSkewMs;
}
