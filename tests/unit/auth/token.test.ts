import { describe, expect, it } from 'vitest';
import { mintToken, tokenExpiry } from '../../../src/auth/token.js';

const KEY = '0123456789abcdef0123456789abcdef';

/** Same vector as `server/src/token.rs` (computed independently in Python). */
const CROSS_LANGUAGE_VECTOR =
  'v1.eyJzdWIiOiJ1c2VyMTIzIiwicm9vbSI6IndvcmxkLWEiLCJleHAiOjE5MDAwMDAwMDB9.' +
  'SKvpzrvGtx-wpEWTUkMKObCC_86rT2sDd8EtyNlB-j8';

describe('mintToken', () => {
  it('produces the token the SFU verifies, byte for byte', async () => {
    await expect(
      mintToken(KEY, { sub: 'user123', room: 'world-a', exp: 1_900_000_000 }),
    ).resolves.toBe(CROSS_LANGUAGE_VECTOR);
  });

  it('encodes non-ASCII ids as UTF-8', async () => {
    const token = await mintToken(KEY, { sub: 'ünï', room: 'wörld', exp: 1 });
    const payload = token.split('.')[1] ?? '';
    const json = Buffer.from(payload, 'base64url').toString('utf8');
    expect(JSON.parse(json)).toEqual({ sub: 'ünï', room: 'wörld', exp: 1 });
  });
});

describe('tokenExpiry', () => {
  it('reads exp from a token', () => {
    expect(tokenExpiry(CROSS_LANGUAGE_VECTOR)).toBe(1_900_000_000);
  });

  it('reads payloads that use every base64url character and padding length', async () => {
    // "~~~" and "???" encode to "-" or "_" at some alignment; the ids vary the length.
    for (const sub of ['~', '~~', '~~~', '~~~~', '?', '??', '???', '????', 'ÿÿ', 'þÿþÿ']) {
      const token = await mintToken(KEY, { sub, room: sub, exp: 42 });
      expect(token).toMatch(/^v1\.[\w-]+\.[\w-]{43}$/);
      expect(tokenExpiry(token), sub).toBe(42);
    }
  });

  it('needs exactly the version, a payload with a numeric exp, and a mac', () => {
    const payload = (claims: unknown) => Buffer.from(JSON.stringify(claims)).toString('base64url');
    const good = payload({ exp: 7 });
    expect(tokenExpiry(`v1.${good}.mac`)).toBe(7);
    const bad = [`v2.${good}.mac`, `v1.${good}`, `v1.${good}.`, `v1..mac`, `v1.${good}.mac.more`];
    bad.push(`v1.${payload({ exp: '7' })}.mac`, `v1.${payload(null)}.mac`);
    for (const token of bad) expect(tokenExpiry(token), token).toBeUndefined();
  });

  it('returns undefined for anything else', () => {
    for (const bad of ['', 'change-me', 'v1.!!.x', 'v1.e30.x', 'v2.a.b']) {
      expect(tokenExpiry(bad), bad).toBeUndefined();
    }
  });
});
