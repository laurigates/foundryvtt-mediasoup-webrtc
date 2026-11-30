/**
 * Signed per-user SFU tokens (ADR-006), minted in a GM's browser.
 *
 * Format: `v1.<payload>.<mac>`, where `payload` is the unpadded base64url of
 * the JSON `{"sub","room","exp"}` and `mac` the unpadded base64url
 * HMAC-SHA256 of `v1.<payload>`. Must stay byte-identical to
 * `server/src/token.rs`; both test suites pin the same vector.
 *
 * Needs `crypto.subtle`, i.e. a secure context (HTTPS or localhost) — which
 * A/V capture already requires.
 */

export interface TokenClaims {
  /** FoundryVTT user id. */
  sub: string;
  /** Room: the FoundryVTT world id. */
  room: string;
  /** Expiry, Unix seconds. */
  exp: number;
}

const VERSION = 'v1';

function base64url(bytes: Uint8Array): string {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function fromBase64url(text: string): Uint8Array {
  const b64 = text.replace(/-/g, '+').replace(/_/g, '/');
  const binary = atob(b64 + '='.repeat((4 - (b64.length % 4)) % 4));
  return Uint8Array.from(binary, (c) => c.charCodeAt(0));
}

/** Mint a token for `claims`, signed with the shared signing key. */
export async function mintToken(key: string, claims: TokenClaims): Promise<string> {
  const encoder = new TextEncoder();
  // Field order matters for byte-identity with the Rust serializer.
  const json = JSON.stringify({ sub: claims.sub, room: claims.room, exp: claims.exp });
  const signed = `${VERSION}.${base64url(encoder.encode(json))}`;
  const hmacKey = await crypto.subtle.importKey(
    'raw',
    encoder.encode(key),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const mac = await crypto.subtle.sign('HMAC', hmacKey, encoder.encode(signed));
  return `${signed}.${base64url(new Uint8Array(mac))}`;
}

/**
 * The expiry of a token, unverified (only the SFU can verify), or undefined
 * when `token` is not a v1 token. Used to decide when to ask for a new one.
 */
export function tokenExpiry(token: string): number | undefined {
  const [version, payload, mac, extra] = token.split('.');
  if (version !== VERSION || !payload || !mac || extra !== undefined) return undefined;
  try {
    const claims = JSON.parse(new TextDecoder().decode(fromBase64url(payload)));
    return typeof claims?.exp === 'number' ? claims.exp : undefined;
  } catch {
    return undefined;
  }
}
