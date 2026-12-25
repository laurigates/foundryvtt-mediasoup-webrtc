/**
 * What the transport core does when things overlap or go wrong halfway: a
 * producer that closes while it is being consumed, a track stopped while it is
 * being produced, sockets that never open. Plus the backoff arithmetic.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  computeBackoffDelay,
  MediaSoupVTTClient,
  parseNudge,
  type RemoteTrackInfo,
} from '../../src/client/MediaSoupVTTClient';
import { CONNECTION_TIMEOUT_MS } from '../../src/constants';
import { FakeSfu } from './helpers/fake-ws';
import { audioTrack, videoTrack } from './helpers/media';
import { createCore, flush, SERVER_URL, TOKEN, until } from './helpers/peers';

let sfu: FakeSfu;

beforeEach(() => {
  sfu = new FakeSfu({ token: TOKEN });
});

async function connected(options: Partial<Parameters<typeof createCore>[0]> = {}) {
  const { core } = createCore({ sfu, ...options });
  await core.connect();
  await flush();
  return { core, socket: sfu.lastSocket };
}

describe('computeBackoffDelay', () => {
  const policy = { baseDelayMs: 1000, maxDelayMs: 10_000 };

  it.each([
    // attempt, random, delay
    [0, 0, 1000],
    [0, 1, 1000],
    [2, 0, 2000],
    [2, 0.5, 3000],
    [2, 1, 4000],
    [10, 0, 5000],
    [10, 1, 10_000],
    [-3, 1, 1000],
  ])('attempt %i with random %f waits %i ms', (attempt, random, delay) => {
    expect(computeBackoffDelay(attempt, policy, () => random)).toBe(delay);
  });

  it('never waits longer than the maximum, even when the base is above it', () => {
    expect(computeBackoffDelay(0, { baseDelayMs: 50, maxDelayMs: 20 }, () => 1)).toBe(20);
  });
});

it('parseNudge refuses a nudgeId that is not a finite number', () => {
  const nudge = { from: 'DM', text: 'Your turn', nudgeId: 3 };
  expect(parseNudge(nudge)).toEqual(nudge);
  expect(parseNudge({ ...nudge, nudgeId: '3' })).toBeNull();
  expect(parseNudge({ ...nudge, nudgeId: Number.NaN })).toBeNull();
});

describe('opening the socket', () => {
  it('gives every client its own session id, also without crypto.randomUUID', () => {
    const ids = [new MediaSoupVTTClient(), new MediaSoupVTTClient()].map((c) => c.sessionId);
    vi.stubGlobal('crypto', {});
    ids.push(new MediaSoupVTTClient().sessionId, new MediaSoupVTTClient().sessionId);
    vi.unstubAllGlobals();
    expect(new Set(ids).size).toBe(4);
    for (const id of ids) expect(id).toMatch(/^[\w-]{12,}$/);
  });

  it('gives up on a server that does not answer, and closes the socket', async () => {
    sfu.unreachableHosts.add(new URL(SERVER_URL).host);
    const { core } = createCore({ sfu, connectionTimeoutMs: 20 });
    await expect(core.connect()).rejects.toThrow('Connection timed out after 20 ms.');
    expect(sfu.lastSocket.closedByClient).toBe(true);
    expect(core.socket).toBeNull();
    expect(core.state).toBe('failed');
  });

  it('waits the default time when none is given', async () => {
    vi.useFakeTimers();
    try {
      sfu.unreachableHosts.add(new URL(SERVER_URL).host);
      const { core } = createCore({ sfu });
      const attempt = expect(core.connect()).rejects.toThrow('timed out');
      await vi.advanceTimersByTimeAsync(CONNECTION_TIMEOUT_MS - 1);
      expect(core.state).toBe('connecting');
      await vi.advanceTimersByTimeAsync(1);
      await attempt;
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    [1006, 'WebSocket connection error.'],
    [1013, 'WebSocket closed before opening (code 1013).'],
  ])('fails when the server closes it first with code %i', async (code, message) => {
    const { core } = createCore({ sfu });
    const attempt = core.connect();
    sfu.lastSocket.serverClose(code);
    await expect(attempt).rejects.toThrow(message);
    expect(core.state).toBe('failed');
  });

  it('disconnect() during the attempt fails it at once and does not reconnect', async () => {
    sfu.unreachableHosts.add(new URL(SERVER_URL).host);
    const { core } = createCore({ sfu });
    const attempt = core.connect();
    core.disconnect();
    await expect(attempt).rejects.toThrow('Disconnected.');
    await flush(60);
    expect(core.state).toBe('disconnected');
    expect(sfu.sockets).toHaveLength(1);
  });
});

describe('requests', () => {
  it('fails at once when the socket refuses the frame', async () => {
    const { core, socket } = await connected();
    vi.spyOn(socket, 'send').mockImplementation(() => {
      throw new Error('buffer full');
    });
    await expect(core.request('getProducers')).rejects.toMatchObject({
      message: 'buffer full',
      failure: 'closed',
      requestType: 'getProducers',
    });
    expect(core.requestMap.size).toBe(0);
    core.disconnect();
  });

  it('fails what is still waiting when the connection is closed', async () => {
    const { core } = await connected();
    sfu.override({ type: 'getProducers', hang: true });
    const waiting = core.request('getProducers');
    core.disconnect();
    await expect(waiting).rejects.toMatchObject({ failure: 'closed' });
  });

  it('survives a frame that is not JSON', async () => {
    const { core, socket } = await connected();
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    expect(() => socket.onmessage?.({ data: 'not json' })).not.toThrow();
    expect(log).toHaveBeenCalledWith(expect.stringContaining('Could not parse'));
    log.mockRestore();
    expect(core.isConnected).toBe(true);
    core.disconnect();
  });
});

describe('a remote producer that changes while it is being consumed', () => {
  /** `me` is in the room; `other` starts to send once `arrange` has set up the race. */
  async function race(arrange: (core: MediaSoupVTTClient) => void) {
    const me = await connected();
    const other = await connected({ userId: 'userB' });
    const added: RemoteTrackInfo[] = [];
    me.core.on('consumerAdded', (info) => added.push(info));
    arrange(me.core);
    await other.core.startLocalAudio(audioTrack());
    await until(() => me.socket.requests('consume').length === 1);
    await flush(30);
    return { me, other, added };
  }

  /** Run `during` after the consume reply, while mediasoup-client sets up the consumer. */
  function duringSetup(core: MediaSoupVTTClient, during: (producerId: string) => void): void {
    const transport = core.recvTransport;
    if (!transport) throw new Error('no receive transport');
    const consume = transport.consume.bind(transport);
    vi.spyOn(transport, 'consume').mockImplementation(async (options: any) => {
      during(options.producerId);
      return consume(options);
    });
  }

  it('is dropped when it closed before the consume reply', async () => {
    const { me, other, added } = await race(() => {
      sfu.override({
        type: 'consume',
        before: (socket, { producerId }) =>
          sfu.deliver(socket, { type: 'producerClosed', producerId }),
      });
    });
    expect(added).toEqual([]);
    expect(me.core.consumers.size).toBe(0);
    expect(me.socket.requests('consumerResume')).toEqual([]);
    me.core.disconnect();
    other.core.disconnect();
  });

  it('is closed again when it closed during setup', async () => {
    const { me, other, added } = await race((core) =>
      duringSetup(core, (id) => core.handleRemoteProducerClosed(id)),
    );
    expect(added).toEqual([]);
    expect(me.core.consumers.size).toBe(0);
    expect(me.core.getRemoteUserIds()).toEqual([]);
    me.core.disconnect();
    other.core.disconnect();
  });

  it('is announced as paused when it was paused during setup', async () => {
    const { me, other, added } = await race((core) =>
      duringSetup(core, (id) => core.handleRemoteProducerPaused(id, true)),
    );
    expect(added.map((info) => info.producerPaused)).toEqual([true]);
    expect(me.core.getRemoteTrackInfo('userB').audio?.producerPaused).toBe(true);
    me.core.disconnect();
    other.core.disconnect();
  });

  it('follows the consume reply over an older pause notification', async () => {
    const { me, other, added } = await race(() => {
      sfu.override({
        type: 'consume',
        before: (socket, { producerId }) =>
          sfu.deliver(socket, { type: 'producerPaused', producerId }),
      });
    });
    expect(added.map((info) => info.producerPaused)).toEqual([false]);
    me.core.disconnect();
    other.core.disconnect();
  });

  it('is dropped when the connection ended during setup', async () => {
    const { me, other, added } = await race((core) => duringSetup(core, () => core.disconnect()));
    expect(added).toEqual([]);
    expect(me.core.consumers.size).toBe(0);
    other.core.disconnect();
  });

  it('is given up, and can be announced again, when the server has no consumer for it', async () => {
    const { me, other, added } = await race(() => sfu.override({ type: 'consume', data: {} }));
    expect(added).toEqual([]);
    const [producer] = sfu.producersOf('userB');
    if (!producer) throw new Error('no producer');
    await me.core.handleNewRemoteProducer({
      producerId: producer.id,
      userId: 'userB',
      kind: 'audio',
    });
    expect(added).toHaveLength(1);
    me.core.disconnect();
    other.core.disconnect();
  });

  it('tells the server when the remote track ends in the browser', async () => {
    const { me, other, added } = await race(() => {});
    const removed: RemoteTrackInfo[] = [];
    me.core.on('consumerRemoved', (info) => removed.push(info));
    const [info] = added;
    if (!info) throw new Error('nothing was consumed');
    (info.track as any).remoteStop();
    await flush();
    expect(me.socket.requests('closeConsumer')).toHaveLength(1);
    expect(removed).toMatchObject([
      { userId: 'userB', kind: 'audio', producerId: info.producerId, producerPaused: false },
    ]);
    me.core.disconnect();
    other.core.disconnect();
  });
});

describe('a local track that changes while it is being produced', () => {
  it('is closed on the server when it was stopped meanwhile', async () => {
    const { core, socket } = await connected();
    const producing = core.startLocalAudio(audioTrack());
    core.stopLocalAudio();
    await expect(producing).resolves.toBeNull();
    await flush();
    expect(core.producers.size).toBe(0);
    expect(socket.requests('closeProducer')).toHaveLength(1);
    expect(sfu.producersOf(core.userId)).toEqual([]);
    core.disconnect();
  });

  it.each([
    [false, true, 'pauseProducer'],
    [true, false, 'resumeProducer'],
  ])('started with paused=%s ends with paused=%s', async (start, end, request) => {
    const { core, socket } = await connected();
    const producing = core.startLocalAudio(audioTrack(), { paused: start });
    if (end) core.pauseProducer('mic');
    else core.resumeProducer('mic');
    const producer = await producing;
    await flush();
    expect(producer?.paused).toBe(end);
    expect(socket.requests(request)).toEqual([
      expect.objectContaining({ producerId: producer?.id }),
    ]);
    expect(sfu.producersOf(core.userId)[0]?.paused).toBe(end);
    core.disconnect();
  });

  it('is closed when the connection ended meanwhile', async () => {
    const { core } = await connected();
    const transport = core.sendTransport;
    if (!transport) throw new Error('no send transport');
    const produce = transport.produce.bind(transport);
    let created: any;
    vi.spyOn(transport, 'produce').mockImplementation(async (options: any) => {
      created = await produce(options);
      core.disconnect();
      return created;
    });
    await expect(core.startLocalAudio(audioTrack())).resolves.toBeNull();
    expect(created.closed).toBe(true);
    expect(core.producers.size).toBe(0);
  });

  it('two calls for one tag make one producer, with the second track', async () => {
    const { core, socket } = await connected();
    const [first, second] = [audioTrack(), audioTrack()];
    const [a, b] = await Promise.all([core.startLocalAudio(first), core.startLocalAudio(second)]);
    expect(a).toBe(b);
    expect(b?.track).toBe(second);
    expect(socket.requests('produce')).toHaveLength(1);
    core.disconnect();
  });
});

describe('local tracks', () => {
  it('can be produced only when connected', async () => {
    const { core } = createCore({ sfu });
    expect(core.canProduce('audio')).toBe(false);
    await expect(core.startLocalAudio(audioTrack())).rejects.toThrow('Not connected.');
    await core.connect();
    await flush();
    expect(core.canProduce('audio')).toBe(true);
    // The refused track is not sent later.
    expect(sfu.requests('produce')).toEqual([]);
    core.disconnect();
  });

  it('replaceTrack swaps the track, and a reconnect sends the new one', async () => {
    const { core, socket } = await connected();
    expect(await core.replaceTrack('webcam', videoTrack())).toBe(false);
    await core.startLocalVideo(videoTrack());
    const next = videoTrack();
    expect(await core.replaceTrack('webcam', next)).toBe(true);
    expect(core.getProducer('webcam')?.track).toBe(next);
    socket.serverClose(1006);
    await until(() => sfu.sockets.length === 2 && core.producers.size === 1);
    expect(core.getProducer('webcam')?.track).toBe(next);
    core.disconnect();
  });

  it('reports a track that the browser ended', async () => {
    const { core } = await connected();
    const ended: unknown[] = [];
    core.on('localTrackEnded', (event) => ended.push(event));
    const track = audioTrack();
    await core.startLocalAudio(track);
    (track as any).remoteStop();
    expect(ended).toEqual([{ tag: 'mic', kind: 'audio' }]);
    core.disconnect();
  });

  it('does not re-send a track that ended while reconnecting, and reports it', async () => {
    const { core, socket } = await connected();
    const track = audioTrack();
    await core.startLocalAudio(track);
    const ended: unknown[] = [];
    core.on('localTrackEnded', (event) => ended.push(event));
    socket.serverClose(1006);
    track.stop();
    await until(() => core.isConnected);
    await flush();
    expect(ended).toEqual([{ tag: 'mic', kind: 'audio' }]);
    expect(sfu.lastSocket.requests('produce')).toEqual([]);
    core.disconnect();
  });
});

describe('the reconnect loop', () => {
  it('connect() during the wait connects at once and ends the loop', async () => {
    const { core, socket } = await connected({
      reconnect: { baseDelayMs: 5000, maxDelayMs: 5000, maxAttempts: 3 },
    });
    socket.serverClose(1006);
    expect(core.isReconnecting).toBe(true);
    await core.connect();
    expect(core.isConnected).toBe(true);
    expect(core.isReconnecting).toBe(false);
    expect(sfu.sockets).toHaveLength(2);
    core.disconnect();
  });

  it('keeps counting attempts when the connection drops right after it came up', async () => {
    const { core } = await connected({
      reconnect: { baseDelayMs: 200, maxDelayMs: 400, maxAttempts: 3 },
      random: () => 0,
    });
    const attempts: number[] = [];
    core.on('reconnecting', ({ attempt }) => attempts.push(attempt));
    sfu.lastSocket.serverClose(1006);
    await until(() => core.isConnected, 2000);
    sfu.lastSocket.serverClose(1006);
    expect(attempts).toEqual([1, 2]);
    // Up for as long as the maximum delay: the count starts over.
    await until(() => core.isConnected, 2000);
    await flush(420);
    sfu.lastSocket.serverClose(1006);
    expect(attempts).toEqual([1, 2, 1]);
    core.disconnect();
  });
});
