export const DEFAULT_BLOCKLIST_PATTERNS: string[] = [
  'checkout.stripe.com',
  'paypal.com/checkout',
  'pay.google.com',
  '1password.com',
  'vault.bitwarden.com',
  '/\\/checkout(?:\\/|$|\\?)/',
  '/\\/billing\\/payment/'
];

export const BLOCKED_SCHEMES = new Set([
  'chrome:',
  'chrome-extension:',
  'devtools:',
  'edge:',
  'brave:',
  'vivaldi:',
  'view-source:',
  'file:',
  'javascript:',
  'data:'
]);

export const DEFAULT_BLOCKED_BRIDGE_PORTS = new Set(['9222', '9229', '41925']);

const BLOCKED_METADATA_HOSTNAMES = new Set([
  'metadata',
  'instance-data',
  'metadata.google.internal',
  'metadata.azure.internal',
  'metadata.packet.net',
  'metadata.tencentyun.com'
]);

const DNS_REBIND_METADATA_RX =
  /(?:^|[.-])(?:169[.-]254(?:[.-]\d{1,3}){2}|100[.-]100[.-]100[.-]200)(?:$|\.)/i;

const SENSITIVE_QUERY_KEYS_RX =
  /^(?:token|access_token|id_token|refresh_token|api_key|apikey|key|secret|password|passwd|auth|session|session_id|code|sig|signature)$/i;

function isBlockedIpv4Octets(a: number, b: number, c: number, d: number): boolean {
  if (
    !Number.isInteger(a) ||
    !Number.isInteger(b) ||
    !Number.isInteger(c) ||
    !Number.isInteger(d) ||
    a < 0 ||
    a > 255 ||
    b < 0 ||
    b > 255 ||
    c < 0 ||
    c > 255 ||
    d < 0 ||
    d > 255
  ) {
    return false;
  }
  // 0.0.0.0/8
  if (a === 0) return true;
  // 169.254.0.0/16 Link-Local & Cloud Metadata (AWS/GCP/Azure/Oracle/ECS)
  if (a === 169 && b === 254) return true;
  // 100.100.100.200 Alibaba/Tencent cloud metadata
  if (a === 100 && b === 100 && c === 100 && d === 200) return true;
  return false;
}

export function isBlockedCloudMetadataOrZeroHost(rawHostname: string): boolean {
  let host = String(rawHostname || '')
    .trim()
    .toLowerCase()
    .replace(/\.+$/, '');
  if (!host) return false;

  // Normalize numeric/hex/octal IPv4 forms via WHATWG URL parser (e.g. 2852039166 or 0xa9fea9fe)
  if (!host.startsWith('[') && !host.includes(':')) {
    try {
      const reparsed = new URL(`http://${host}/`).hostname.toLowerCase().replace(/\.+$/, '');
      if (reparsed) host = reparsed;
    } catch {
      // ignore unparseable host
    }
  }

  if (BLOCKED_METADATA_HOSTNAMES.has(host)) return true;
  if (DNS_REBIND_METADATA_RX.test(host)) return true;

  const ipv4Match = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (ipv4Match) {
    const [, a, b, c, d] = ipv4Match;
    if (isBlockedIpv4Octets(Number(a), Number(b), Number(c), Number(d))) {
      return true;
    }
  }

  // IPv6 forms like [::], [::ffff:169.254.169.254], [::ffff:a9fe:a9fe]
  const unwrapped = host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host;
  if (unwrapped === '::' || unwrapped === '0:0:0:0:0:0:0:0') return true;

  const v4MappedDotted = unwrapped.match(/^::ffff:(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/i);
  if (v4MappedDotted) {
    const [, a, b, c, d] = v4MappedDotted;
    if (isBlockedIpv4Octets(Number(a), Number(b), Number(c), Number(d))) {
      return true;
    }
  }

  const v4MappedHex = unwrapped.match(/^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i);
  if (v4MappedHex) {
    const hi = parseInt(v4MappedHex[1], 16);
    const lo = parseInt(v4MappedHex[2], 16);
    const a = (hi >> 8) & 0xff;
    const b = hi & 0xff;
    const c = (lo >> 8) & 0xff;
    const d = lo & 0xff;
    if (isBlockedIpv4Octets(a, b, c, d)) {
      return true;
    }
  }

  return false;
}

export function prescreenUrl(
  rawUrl: string,
  blocklist: string[] = DEFAULT_BLOCKLIST_PATTERNS,
  blockedPorts: Set<string> = DEFAULT_BLOCKED_BRIDGE_PORTS
): { allowed: boolean; reason?: string } {
  const trimmed = String(rawUrl || '').trim();
  if (!trimmed) {
    return { allowed: false, reason: 'Empty URL is not allowed.' };
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { allowed: false, reason: `Invalid URL: ${trimmed}` };
  }

  const protocol = parsed.protocol.toLowerCase();
  if (BLOCKED_SCHEMES.has(protocol) || (protocol !== 'http:' && protocol !== 'https:')) {
    return {
      allowed: false,
      reason: `Scheme "${protocol}" is blocked. Only http:// and https:// URLs are permitted.`
    };
  }

  if (parsed.port && blockedPorts.has(parsed.port)) {
    return {
      allowed: false,
      reason: `Port ${parsed.port} is reserved and blocked.`
    };
  }

  if (isBlockedCloudMetadataOrZeroHost(parsed.hostname)) {
    return {
      allowed: false,
      reason: `Host "${parsed.hostname}" is blocked (cloud metadata or zero-address).`
    };
  }

  const hostAndPath = `${parsed.hostname}${parsed.pathname}${parsed.search}`.toLowerCase();
  const fullLower = parsed.href.toLowerCase();

  for (const rawPattern of blocklist) {
    const pattern = rawPattern.trim();
    if (!pattern) continue;

    if (pattern.startsWith('/') && pattern.endsWith('/') && pattern.length > 2) {
      try {
        const regex = new RegExp(pattern.slice(1, -1), 'i');
        if (regex.test(fullLower)) {
          return {
            allowed: false,
            reason: `URL matched blocklist pattern ${rawPattern}.`
          };
        }
      } catch {
        // Ignore invalid regex and fall back to substring match
      }
    }

    const lowerPat = pattern.toLowerCase();
    if (hostAndPath.includes(lowerPat) || fullLower.includes(lowerPat)) {
      return {
        allowed: false,
        reason: `URL matched blocklist entry "${rawPattern}".`
      };
    }
  }

  return { allowed: true };
}

export function scrubSensitiveUrl(rawUrl: string): string {
  const trimmed = String(rawUrl || '').trim();
  if (!trimmed) return '';
  try {
    const parsed = new URL(trimmed);
    let mutated = false;
    for (const [k] of parsed.searchParams.entries()) {
      if (SENSITIVE_QUERY_KEYS_RX.test(k)) {
        parsed.searchParams.set(k, '[REDACTED]');
        mutated = true;
      }
    }
    if (parsed.username || parsed.password) {
      parsed.username = parsed.username ? '[REDACTED]' : '';
      parsed.password = parsed.password ? '[REDACTED]' : '';
      mutated = true;
    }
    return mutated ? parsed.toString() : trimmed;
  } catch {
    return trimmed;
  }
}

export function normalizeBlocklist(entries: string[]): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const item of entries) {
    const cleaned = item.trim();
    if (!cleaned || seen.has(cleaned)) continue;
    seen.add(cleaned);
    result.push(cleaned);
  }
  return result;
}

export function matchesRequestPrefix(url: string, prefix: string): boolean {
  const clean = prefix.trim();
  if (!clean) return true;
  if (clean.startsWith('/')) {
    try {
      return new URL(url).pathname.startsWith(clean);
    } catch {
      return url.includes(clean);
    }
  }
  return url.startsWith(clean) || url.includes(clean);
}

const EXTENSION_DIAGNOSTIC_SOURCE_RX = /(?:chrome|moz|edge)-extension:\/\//i;

export function isExtensionDiagnosticSource(entry: { text?: string; sourceUrl?: string }): boolean {
  if (entry.sourceUrl && EXTENSION_DIAGNOSTIC_SOURCE_RX.test(entry.sourceUrl)) {
    return true;
  }
  if (entry.text && EXTENSION_DIAGNOSTIC_SOURCE_RX.test(entry.text)) {
    return true;
  }
  return false;
}
