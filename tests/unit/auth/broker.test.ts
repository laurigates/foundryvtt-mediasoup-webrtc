import { describe, expect, it, vi } from 'vitest';
import {
  type ModuleSocket,
  TOKEN_REFRESH_MARGIN_S,
  TOKEN_TTL_S,
  TokenBroker,
  type TokenBrokerDeps,
} from '../../../src/auth/broker.js';
import { mintToken, tokenExpiry } from '../../../src/auth/token.js';

const KEY = '0123456789abcdef0123456789abcdef';
const WORLD = 'world-a';
const NOW_MS = 1_800_000_000_000;
const NOW_S = NOW_MS / 1000;

type Handler = (data: unknown, senderId: string) => void;

/**
 * Foundry's server relay for `module.*` channels: a message reaches every
 * other connected user (or only `recipients`), together with the sender's
 * user id taken from the sender's session, which the sender cannot forge.
 */
class Relay {
  readonly handlers = new Map<string, Handler[]>();
  readonly sent: { from: string; data: unknown; recipients?: string[] }[] = [];

  socketFor(userId: string): ModuleSocket {
    return {
      emit: (event, data, options) => {
        expect(event).toBe('module.mediasoup-vtt');
        this.sent.push({ from: userId, data, recipients: options?.recipients });
        for (const [id, handlers] of this.handlers) {
          if (id === userId) continue;
          if (options?.recipients && !options.recipients.includes(id)) continue;
          for (const handler of handlers) handler(data, userId);
        }
      },
      on: (event, handler) => {
        expect(event).toBe('module.mediasoup-vtt');
        const list = this.handlers.get(userId) ?? [];
        list.push(handler);
        this.handlers.set(userId, list);
      },
      off: (_event, handler) => {
        const list = this.handlers.get(userId) ?? [];
        this.handlers.set(
          userId,
          list.filter((h) => h !== handler),
        );
      },
    };
  }
}

const GMS = new Set(['gm']);

function memoryStorage(): Pick<Storage, 'getItem' | 'setItem' | 'removeItem'> & {
  data: Map<string, string>;
} {
  const data = new Map<string, string>();
  return {
    data,
    getItem: (k) => data.get(k) ?? null,
    setItem: (k, v) => void data.set(k, v),
    removeItem: (k) => void data.delete(k),
  };
}

function broker(
  relay: Relay,
  userId: string,
  overrides: Partial<TokenBrokerDeps> = {},
): TokenBroker {
  const b = new TokenBroker({
    socket: relay.socketFor(userId),
    worldId: () => WORLD,
    selfId: () => userId,
    isGM: (id) => GMS.has(id),
    signingKey: () => (GMS.has(userId) ? KEY : ''),
    storage: memoryStorage(),
    now: () => NOW_MS,
    timeoutMs: 50,
    ...overrides,
  });
  b.listen();
  return b;
}

async function claimsOf(token: string | undefined) {
  expect(token).toBeTypeOf('string');
  const payload = (token as string).split('.')[1] ?? '';
  return JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
}

describe('TokenBroker', () => {
  it('lets a GM with the key mint its own token without asking anyone', async () => {
    const relay = new Relay();
    const token = await broker(relay, 'gm').getToken();
    expect(await claimsOf(token)).toEqual({ sub: 'gm', room: WORLD, exp: NOW_S + TOKEN_TTL_S });
    expect(relay.sent).toEqual([]);
  });

  it('gets a player a token for its own id from an online GM, sent to it alone', async () => {
    const relay = new Relay();
    broker(relay, 'gm');
    broker(relay, 'other-player');
    const token = await broker(relay, 'player').getToken();

    expect(await claimsOf(token)).toEqual({
      sub: 'player',
      room: WORLD,
      exp: NOW_S + TOKEN_TTL_S,
    });
    const grant = relay.sent.find((m) => m.from === 'gm');
    expect(grant?.recipients).toEqual(['player']);
  });

  /** The impersonation fix: the GM signs the relay's sender id, never a claimed id. */
  it('ignores any user id a requester puts in its request', async () => {
    const relay = new Relay();
    broker(relay, 'gm');
    const attacker = relay.socketFor('attacker');
    const received: unknown[] = [];
    attacker.on('module.mediasoup-vtt', (data) => received.push(data));

    attacker.emit('module.mediasoup-vtt', {
      type: 'tokenRequest',
      requestId: 'r1',
      userId: 'victim',
      sub: 'victim',
    });
    await vi.waitFor(() => expect(received).toHaveLength(1));

    const grant = received[0] as { token: string };
    expect((await claimsOf(grant.token)).sub).toBe('attacker');
  });

  it('ignores a grant from a non-GM', async () => {
    const relay = new Relay();
    const forger = relay.socketFor('forger');
    forger.on('module.mediasoup-vtt', (data: any) => {
      if (data?.type === 'tokenRequest') {
        forger.emit('module.mediasoup-vtt', {
          type: 'tokenGrant',
          requestId: data.requestId,
          token: 'v1.forged.token',
        });
      }
    });
    await expect(broker(relay, 'player').getToken()).resolves.toBeUndefined();
  });

  it('a GM without the key stays silent; the request times out', async () => {
    const relay = new Relay();
    broker(relay, 'gm', { signingKey: () => '' });
    await expect(broker(relay, 'player').getToken()).resolves.toBeUndefined();
  });

  it('reuses a cached token while it is fresh, without asking', async () => {
    const relay = new Relay();
    const storage = memoryStorage();
    const cached = await mintToken(KEY, {
      sub: 'player',
      room: WORLD,
      exp: NOW_S + TOKEN_REFRESH_MARGIN_S + 10,
    });
    storage.setItem(`mediasoup-vtt.token.${WORLD}.player`, cached);
    await expect(broker(relay, 'player', { storage }).getToken()).resolves.toBe(cached);
    expect(relay.sent).toEqual([]);
  });

  it('refreshes a token near expiry, and caches the new one', async () => {
    const relay = new Relay();
    broker(relay, 'gm');
    const storage = memoryStorage();
    const old = await mintToken(KEY, { sub: 'player', room: WORLD, exp: NOW_S + 3600 });
    storage.setItem(`mediasoup-vtt.token.${WORLD}.player`, old);

    const token = await broker(relay, 'player', { storage }).getToken();
    expect(tokenExpiry(token as string)).toBe(NOW_S + TOKEN_TTL_S);
    expect(storage.data.get(`mediasoup-vtt.token.${WORLD}.player`)).toBe(token);
  });

  it('falls back to a cached, still valid token when no GM answers', async () => {
    const relay = new Relay();
    const storage = memoryStorage();
    const old = await mintToken(KEY, { sub: 'player', room: WORLD, exp: NOW_S + 3600 });
    storage.setItem(`mediasoup-vtt.token.${WORLD}.player`, old);
    await expect(broker(relay, 'player', { storage }).getToken()).resolves.toBe(old);
  });

  it('works without storage (private window)', async () => {
    const relay = new Relay();
    broker(relay, 'gm');
    const token = await broker(relay, 'player', { storage: undefined }).getToken();
    expect((await claimsOf(token)).sub).toBe('player');
  });

  it('stops answering after unlisten', async () => {
    const relay = new Relay();
    const gm = new TokenBroker({
      socket: relay.socketFor('gm'),
      worldId: () => WORLD,
      selfId: () => 'gm',
      isGM: (id) => GMS.has(id),
      signingKey: () => KEY,
      storage: undefined,
      now: () => NOW_MS,
    });
    const unlisten = gm.listen();
    unlisten();
    await expect(broker(relay, 'player').getToken()).resolves.toBeUndefined();
  });

  /** Review finding: a GM's per-connect mint changed the token every time. */
  it('reuses its own minted token while it is fresh, and re-mints for a new key', async () => {
    const relay = new Relay();
    let now = NOW_MS;
    let key = KEY;
    const gm = broker(relay, 'gm', { now: () => now, signingKey: () => key });
    const first = await gm.getToken();
    now += 60_000;
    await expect(gm.getToken()).resolves.toBe(first);

    key = 'another-key-another-key-another!!';
    const rotated = await gm.getToken();
    expect(rotated).not.toBe(first);
    expect(rotated?.split('.')[2]).not.toBe(first?.split('.')[2]);
  });

  /** Review finding: a token the SFU refused stayed cached for days. */
  it('refresh() drops a refused cached token and asks a GM again', async () => {
    const relay = new Relay();
    broker(relay, 'gm');
    const storage = memoryStorage();
    const stale = await mintToken('old-key-old-key-old-key-old-key!', {
      sub: 'player',
      room: WORLD,
      exp: NOW_S + TOKEN_TTL_S,
    });
    storage.setItem(`mediasoup-vtt.token.${WORLD}.player`, stale);
    const player = broker(relay, 'player', { storage });
    await expect(player.getToken()).resolves.toBe(stale);

    const fresh = await player.refresh();
    expect(fresh).not.toBe(stale);
    expect((await claimsOf(fresh)).sub).toBe('player');
    expect(storage.data.get(`mediasoup-vtt.token.${WORLD}.player`)).toBe(fresh);
  });

  it('refresh() with no GM online forgets the refused token', async () => {
    const relay = new Relay();
    const storage = memoryStorage();
    const stale = await mintToken(KEY, { sub: 'player', room: WORLD, exp: NOW_S + TOKEN_TTL_S });
    storage.setItem(`mediasoup-vtt.token.${WORLD}.player`, stale);
    const player = broker(relay, 'player', { storage });
    await expect(player.refresh()).resolves.toBeUndefined();
    await expect(player.getToken()).resolves.toBeUndefined();
  });

  it('re-mints its own token once less than the refresh margin is left', async () => {
    let now = NOW_MS;
    const gm = broker(new Relay(), 'gm', { now: () => now });
    const first = await gm.getToken();
    now = (NOW_S + TOKEN_TTL_S - TOKEN_REFRESH_MARGIN_S - 1) * 1000;
    await expect(gm.getToken()).resolves.toBe(first);
    now += 1000;
    expect((await claimsOf(await gm.getToken())).exp).toBe(now / 1000 + TOKEN_TTL_S);
  });

  it('offers a cached token without a GM only while a minute or more is left', async () => {
    const offered = async (exp: number) => {
      const storage = memoryStorage();
      const cached = await mintToken(KEY, { sub: 'player', room: WORLD, exp });
      storage.setItem(`mediasoup-vtt.token.${WORLD}.player`, cached);
      return (await broker(new Relay(), 'player', { storage }).getToken()) === cached;
    };
    await expect(offered(NOW_S + 61)).resolves.toBe(true);
    await expect(offered(NOW_S + 60)).resolves.toBe(false);
    await expect(offered(NOW_S - 3600)).resolves.toBe(false);
  });

  it('asks again when the cached token has exactly the refresh margin left', async () => {
    const relay = new Relay();
    const storage = memoryStorage();
    const cached = await mintToken(KEY, {
      sub: 'player',
      room: WORLD,
      exp: NOW_S + TOKEN_REFRESH_MARGIN_S,
    });
    storage.setItem(`mediasoup-vtt.token.${WORLD}.player`, cached);
    await broker(relay, 'player', { storage }).getToken();
    expect(relay.sent).toHaveLength(1);
  });

  it('never offers a cached value that is not a token', async () => {
    const storage = memoryStorage();
    storage.setItem(`mediasoup-vtt.token.${WORLD}.player`, 'garbage');
    const player = broker(new Relay(), 'player', { storage });
    await expect(player.getToken()).resolves.toBeUndefined();
    expect(storage.data.get(`mediasoup-vtt.token.${WORLD}.player`)).toBe('garbage');
  });

  it('works when the browser blocks storage', async () => {
    const relay = new Relay();
    broker(relay, 'gm');
    const blocked = () => {
      throw new DOMException('blocked', 'SecurityError');
    };
    const storage = { getItem: blocked, setItem: blocked, removeItem: blocked };
    const player = broker(relay, 'player', { storage });
    expect((await claimsOf(await player.getToken())).sub).toBe('player');
    expect((await claimsOf(await player.refresh())).sub).toBe('player');
  });

  describe('with a GM that sends malformed messages', () => {
    /** What a player's getToken gives when a GM answers its request with `answer`. */
    const tokenAfter = (answer: (requestId: string) => unknown) => {
      const relay = new Relay();
      const gm = relay.socketFor('gm');
      gm.on('module.mediasoup-vtt', (data: any) => {
        gm.emit('module.mediasoup-vtt', answer(data.requestId));
      });
      return broker(relay, 'player').getToken();
    };

    it.each<[string, (requestId: string) => unknown]>([
      ['nothing', () => null],
      ['another type', (requestId) => ({ type: 'other', requestId, token: 'v1.a.b' })],
      ['no token', (requestId) => ({ type: 'tokenGrant', requestId })],
      ['a token that is not text', (requestId) => ({ type: 'tokenGrant', requestId, token: 1 })],
      ['another request id', () => ({ type: 'tokenGrant', requestId: 'x', token: 'v1.a.b' })],
      ['no request id', () => ({ type: 'tokenGrant', token: 'v1.a.b' })],
    ])('ignores %s', async (_name, answer) => {
      await expect(tokenAfter(answer)).resolves.toBeUndefined();
    });
  });

  it.each([[{ type: 'tokenRequest' }], [{ type: 'tokenRequest', requestId: 7 }], [null]])(
    'a GM does not answer the malformed request %j',
    async (request) => {
      const relay = new Relay();
      broker(relay, 'gm');
      const player = relay.socketFor('player');
      player.emit('module.mediasoup-vtt', request);
      player.emit('module.mediasoup-vtt', { type: 'tokenRequest', requestId: 'good' });
      await vi.waitFor(() => expect(relay.sent.some((m) => m.from === 'gm')).toBe(true));
      const answers = relay.sent.filter((m) => m.from === 'gm').map((m) => m.data);
      expect(answers).toEqual([expect.objectContaining({ requestId: 'good' })]);
    },
  );

  it('keeps no timer running once a GM has answered', async () => {
    vi.useFakeTimers();
    try {
      const relay = new Relay();
      broker(relay, 'gm');
      await broker(relay, 'player').getToken();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
});
