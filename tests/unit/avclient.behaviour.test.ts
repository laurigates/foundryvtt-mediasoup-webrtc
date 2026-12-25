/**
 * MediaSoupAVClient driven through the v14 AVMaster / AVSettings fakes and
 * the fake SFU: capture from the AVSettings devices, push-to-talk, mute,
 * hide, device switches, remote users in the camera views, and failures.
 */

import { afterEach, beforeEach, describe, expect, it, type Mock, vi } from 'vitest';
import { resetTokenBroker } from '../../src/auth/index';
import { mintToken } from '../../src/auth/token';
import { changedKeys, relayIceServers } from '../../src/client/MediaSoupAVClient';
import { FakeSfu } from './helpers/fake-ws';
import {
  AVSettings,
  cancelPendingAVSettings,
  foundryEnv,
  LOCAL_USER_ID,
  REMOTE_USER_ID,
  VOICE_THRESHOLD_DB,
} from './helpers/foundry-v14';
import { audioTrack, mediaFakes, videoTrack } from './helpers/media';
import { createAVClient, createCore, flush, TOKEN, until } from './helpers/peers';

const env = foundryEnv();
const gum = () => navigator.mediaDevices.getUserMedia as unknown as Mock;
let sfu: FakeSfu;
let cleanup: Array<() => unknown>;

beforeEach(() => {
  sfu = new FakeSfu({ token: TOKEN });
  cleanup = [];
  gum().mockClear();
  env.cameraViews.render.mockClear();
  env.cameraViews.setUserIsSpeaking.mockClear();
  env.audio.startLevelReports.mockClear();
  env.audio.stopLevelReports.mockClear();
  for (const fn of Object.values(env.notifications)) fn.mockClear();
  mediaFakes().failKinds.clear();
});

afterEach(async () => {
  for (const fn of cleanup.splice(0)) await fn();
  // AVSettings reports changes on a later task; drop any still pending.
  cancelPendingAVSettings();
  env.cameraViews.videos.clear();
  env.cameraViews.speaking.clear();
  env.audio.levelHandlers.clear();
  env.game.webrtc = undefined;
});

/** The local microphone / camera track, as the producers send it. */
function localTrack(client: { localStream: MediaStream | null }, kind: 'audio' | 'video') {
  return kind === 'audio'
    ? client.localStream?.getAudioTracks()[0]
    : client.localStream?.getVideoTracks()[0];
}

function av(options: Omit<Parameters<typeof createAVClient>[0], 'sfu'> = {}) {
  const harness = createAVClient({ sfu, ...options });
  cleanup.push(() => harness.client.destroy());
  return harness;
}

function localProducer(kind: 'audio' | 'video') {
  return sfu.producersOf(LOCAL_USER_ID).find((p) => p.kind === kind);
}

/** The remote user as a second SFU peer. */
async function remotePeer() {
  const { core } = createCore({ sfu, userId: REMOTE_USER_ID });
  cleanup.push(() => core.disconnect());
  await core.connect();
  return core;
}

describe("core's Relay Server setting", () => {
  const custom = { type: 'custom', url: 'turns:turn.example:443', username: 'u', password: 'p' };
  const relay = { urls: 'turns:turn.example:443', username: 'u', credential: 'p' };

  it('maps only a complete custom relay to ICE servers', () => {
    expect(relayIceServers(custom)).toEqual([relay]);
    expect(relayIceServers({ ...custom, url: '  turns:turn.example:443 ' })).toEqual([relay]);
    expect(relayIceServers({ ...custom, type: 'server' })).toEqual([]);
    expect(relayIceServers({ ...custom, url: '' })).toEqual([]);
    expect(relayIceServers({ ...custom, username: '' })).toEqual([]);
    expect(relayIceServers({ ...custom, password: '' })).toEqual([]);
    for (const field of ['url', 'username', 'password']) {
      expect(relayIceServers({ ...custom, [field]: 5 }), field).toEqual([]);
    }
    expect(relayIceServers(undefined)).toEqual([]);
  });

  it('a custom relay reaches both transports; changing it reconnects with the new one', async () => {
    const { master, client, handlers, settings } = av();
    settings.world.turn = custom;
    expect(await master.connect()).toBe(true);
    expect(handlers.map((h) => h.iceServers)).toEqual([[relay], [relay]]);

    settings.world.turn = { ...custom, type: 'server' };
    expect(await master.connect()).toBe(true);
    expect(client.transport.iceServers).toEqual([]);
    expect(handlers.slice(2).map((h) => h.iceServers ?? [])).toEqual([[], []]);
  });
});

describe('per-user SFU tokens (ADR-006)', () => {
  const KEY = '0123456789abcdef0123456789abcdef';
  const authFrames = () => sfu.requests('authenticate');
  const claims = (token: string) =>
    JSON.parse(Buffer.from(token.split('.')[1] ?? '', 'base64url').toString('utf8'));

  beforeEach(() => {
    resetTokenBroker();
    env.game.socket = { emit: vi.fn(), on: vi.fn(), off: vi.fn() };
  });
  afterEach(() => {
    resetTokenBroker();
    delete env.game.socket;
  });

  it('a GM holding the signing key connects with a token for its own user and world', async () => {
    sfu = new FakeSfu({ token: null });
    const { master } = av({ authToken: '' });
    await env.settings.set('mediasoup-vtt', 'mediaSoupSigningKey', KEY);
    expect(await master.connect()).toBe(true);

    const token = authFrames().at(-1)?.token as string;
    expect(token.startsWith('v1.')).toBe(true);
    expect(claims(token)).toMatchObject({ sub: LOCAL_USER_ID, room: env.game.world.id });
  });

  /** Review finding: after a key rotation a player kept offering a refused token. */
  it('drops a refused cached token, asks a GM for a new one and retries once', async () => {
    const GOOD = 'token-from-the-gm';
    sfu = new FakeSfu({ token: GOOD });
    const stale = await mintToken('old-key-old-key-old-key-old-key!', {
      sub: LOCAL_USER_ID,
      room: env.game.world.id,
      exp: Math.floor(Date.now() / 1000) + 7 * 86400,
    });
    const cacheKey = `mediasoup-vtt.token.${env.game.world.id}.${LOCAL_USER_ID}`;
    localStorage.setItem(cacheKey, stale);
    // A GM's browser answering over Foundry's relay (sender id attached).
    const handlers: Array<(data: unknown, senderId: string) => void> = [];
    env.game.socket = {
      on: (_event: string, handler: (data: unknown, senderId: string) => void) =>
        handlers.push(handler),
      off: vi.fn(),
      emit: (_event: string, data: { type: string; requestId: string }) => {
        if (data.type !== 'tokenRequest') return;
        queueMicrotask(() => {
          for (const h of handlers) {
            h({ type: 'tokenGrant', requestId: data.requestId, token: GOOD }, LOCAL_USER_ID);
          }
        });
      },
    };
    try {
      const { master } = av({ authToken: '' });
      expect(await master.connect()).toBe(true);
      expect(authFrames().map((f) => f.token)).toEqual([stale, GOOD]);
      expect(localStorage.getItem(cacheKey)).toBe(GOOD);
    } finally {
      localStorage.removeItem(cacheKey);
    }
  });

  it('a configured shared token still wins (legacy servers)', async () => {
    const { master } = av();
    await env.settings.set('mediasoup-vtt', 'mediaSoupSigningKey', KEY);
    expect(await master.connect()).toBe(true);
    expect(authFrames().at(-1)?.token).toBe(TOKEN);
  });
});

describe('transcription consent (ADR-005)', () => {
  const authFrames = () => sfu.requests('authenticate');

  it('sends the player name and no consent by default', async () => {
    const { master } = av();
    expect(await master.connect()).toBe(true);
    expect(authFrames().at(-1)).toMatchObject({ transcribe: false, userName: 'Alice' });
  });

  it('sends consent once the player ticks the setting, reconnecting to do so', async () => {
    const { master, env } = av();
    expect(await master.connect()).toBe(true);
    await env.settings.set('mediasoup-vtt', 'transcriptionConsent', true);
    expect(await master.connect()).toBe(true);
    expect(authFrames().at(-1)).toMatchObject({ transcribe: true, userName: 'Alice' });
  });
});

describe('nudges from Session Scribe', () => {
  const chatCreate = () => env.foundry.documents.ChatMessage.create as Mock;

  beforeEach(() => chatCreate().mockClear());

  it('shows the nudge as a notification and whispers it to the local user only', async () => {
    const { master } = av();
    expect(await master.connect()).toBe(true);
    sfu.lastSocket.receive({
      type: 'nudge',
      from: 'Lauri',
      text: 'Wait, ask me first',
      nudgeId: 3,
    });
    await until(() => chatCreate().mock.calls.length === 1);

    expect(env.notifications.info).toHaveBeenCalledWith('MEDIASOUPVTT.Nudge.Notification', {
      localize: true,
      format: { from: 'Lauri', text: 'Wait, ask me first' },
      escape: true,
    });
    expect(chatCreate()).toHaveBeenCalledWith({
      content: '<p>Wait, ask me first</p>',
      whisper: [LOCAL_USER_ID],
      speaker: { alias: 'Lauri' },
    });
  });

  it('escapes the nudge text in the chat message (it comes from a phone)', async () => {
    const { master } = av();
    expect(await master.connect()).toBe(true);
    sfu.lastSocket.receive({
      type: 'nudge',
      from: 'Lauri',
      text: '<img src=x onerror=alert(1)> & "go"',
      nudgeId: 4,
    });
    await until(() => chatCreate().mock.calls.length === 1);

    const [data] = chatCreate().mock.calls[0] as [{ content: string }];
    expect(data.content).toBe('<p>&lt;img src=x onerror=alert(1)&gt; &amp; &quot;go&quot;</p>');
    expect(data.content).not.toContain('<img');
  });

  it('a failed chat message is logged, not thrown', async () => {
    const { master } = av();
    expect(await master.connect()).toBe(true);
    chatCreate().mockRejectedValueOnce(new Error('no permission'));
    sfu.lastSocket.receive({ type: 'nudge', from: 'Lauri', text: 'Play it safe', nudgeId: 5 });
    await flush();
    expect(env.notifications.info).toHaveBeenCalledTimes(1);
  });
});

describe('capture and send', () => {
  it('captures the AVSettings devices and sends both tracks (push-to-talk starts the mic paused)', async () => {
    const { master, client } = av({
      settings: { audioSrc: 'mic-2', videoSrc: 'cam-1', voiceMode: 'ptt' },
    });
    expect(await master.connect()).toBe(true);
    await flush(20);

    expect(gum()).toHaveBeenCalledTimes(1);
    const constraints = gum().mock.calls[0]?.[0];
    expect(constraints.audio).toEqual({ deviceId: { ideal: 'mic-2' } });
    expect(constraints.video).toMatchObject({ deviceId: { ideal: 'cam-1' } });

    expect(localProducer('audio')?.paused).toBe(true);
    expect(localProducer('video')?.paused).toBe(false);
    expect(client.isAudioEnabled()).toBe(true);
    expect(client.isVideoEnabled()).toBe(true);
    expect(client.getMediaStreamForUser(LOCAL_USER_ID)).toBe(client.localStream);
    // The levels stream holds a clone, so voice detection survives a paused producer.
    const levels = client.getLevelsStreamForUser(LOCAL_USER_ID);
    expect(levels?.getAudioTracks()).toHaveLength(1);
    expect(levels?.getAudioTracks()[0]).not.toBe(client.localStream?.getAudioTracks()[0]);
  });

  it('in "always" mode the microphone is live on the server', async () => {
    const { master, client } = av({ settings: { voiceMode: 'always' } });
    expect(await master.connect()).toBe(true);
    await flush(20);
    expect(localProducer('audio')?.paused).toBe(false);
    expect(master.broadcasting).toBe(true);
    // The sent tracks are enabled: a disabled track would send silence / black.
    expect(localTrack(client, 'audio')?.enabled).toBe(true);
    expect(localTrack(client, 'video')?.enabled).toBe(true);
  });

  it('push-to-talk press and release resume and pause the mic producer on the server', async () => {
    const { master, client } = av({ settings: { voiceMode: 'ptt' } });
    await master.connect();
    await flush(20);
    master.broadcast(true);
    await until(() => localProducer('audio')?.paused === false);
    expect(client.audioBroadcastEnabled).toBe(true);
    expect(client.localStream?.getAudioTracks()[0]?.enabled).toBe(true);
    master.broadcast(false);
    await until(() => localProducer('audio')?.paused === true);
    expect(client.localStream?.getAudioTracks()[0]?.enabled).toBe(false);
  });

  it('a muted user never broadcasts, even when push-to-talk is pressed', async () => {
    const { master, client, settings } = av({ settings: { voiceMode: 'always' } });
    await master.connect();
    await flush(20);
    expect(localProducer('audio')?.paused).toBe(false);

    settings.set('client', `users.${LOCAL_USER_ID}.muted`, true);
    await until(() => localProducer('audio') === undefined);
    client.toggleBroadcast(true);
    await flush(20);
    expect(localProducer('audio')).toBeUndefined();
    expect(client.audioBroadcastEnabled).toBe(false);

    settings.set('client', `users.${LOCAL_USER_ID}.muted`, false);
    await until(() => localProducer('audio')?.paused === false);
    expect(localTrack(client, 'audio')?.enabled).toBe(true);
  });

  it('muting releases the microphone and unmuting captures it again', async () => {
    const { master, client, settings } = av({ settings: { voiceMode: 'ptt' } });
    await master.connect();
    await flush(20);
    const mic = localTrack(client, 'audio');
    const levels = client.getLevelsStreamForUser(LOCAL_USER_ID)?.getAudioTracks()[0];

    settings.set('client', `users.${LOCAL_USER_ID}.muted`, true);
    await until(() => sfu.requests('closeProducer').length === 1);
    await flush(20);
    // The device is free, so the browser's microphone indicator goes off.
    expect(mic?.readyState).toBe('ended');
    expect(levels?.readyState).toBe('ended');
    expect(localTrack(client, 'audio')).toBeUndefined();
    expect(localTrack(client, 'video')?.readyState).toBe('live');
    // Still reported as available, so core lets the user unmute.
    expect(client.isAudioEnabled()).toBe(true);
    expect(gum()).toHaveBeenCalledTimes(1);

    settings.set('client', `users.${LOCAL_USER_ID}.muted`, false);
    await until(() => localProducer('audio') !== undefined);
    await flush(20);
    // Only the microphone is opened again; push-to-talk keeps it paused.
    expect(gum()).toHaveBeenCalledTimes(2);
    expect(gum().mock.calls[1]?.[0].video).toBe(false);
    expect(localTrack(client, 'audio')?.readyState).toBe('live');
    expect(localProducer('audio')?.paused).toBe(true);
    const newLevels = client.getLevelsStreamForUser(LOCAL_USER_ID)?.getAudioTracks()[0];
    expect(newLevels?.readyState).toBe('live');
    master.broadcast(true);
    await until(() => localProducer('audio')?.paused === false);
  });

  it('a user muted before connecting never opens the microphone', async () => {
    const { master, client } = av({
      settings: { voiceMode: 'always', users: { [LOCAL_USER_ID]: { muted: true } } },
    });
    expect(await master.connect()).toBe(true);
    await flush(20);
    expect(gum()).toHaveBeenCalledTimes(1);
    expect(gum().mock.calls[0]?.[0].audio).toBe(false);
    expect(localProducer('audio')).toBeUndefined();
    expect(client.isAudioEnabled()).toBe(true);
  });

  it('hiding the camera releases it and showing it captures it again', async () => {
    const { master, client, settings } = av();
    await master.connect();
    await flush(20);
    const camera = localTrack(client, 'video');
    expect(camera?.enabled).toBe(true);

    settings.set('client', `users.${LOCAL_USER_ID}.hidden`, true);
    await until(() => localProducer('video') === undefined);
    await flush(20);
    // The camera is closed, so its light goes off; the microphone stays open.
    expect(camera?.readyState).toBe('ended');
    expect(localTrack(client, 'video')).toBeUndefined();
    expect(localTrack(client, 'audio')?.readyState).toBe('live');
    expect(client.isVideoEnabled()).toBe(true);
    expect(master.canUserShareVideo(LOCAL_USER_ID)).toBe(false);

    settings.set('client', `users.${LOCAL_USER_ID}.hidden`, false);
    await until(() => localProducer('video')?.paused === false);
    expect(gum()).toHaveBeenCalledTimes(2);
    expect(gum().mock.calls[1]?.[0].audio).toBe(false);
    expect(localTrack(client, 'video')?.readyState).toBe('live');
    expect(localTrack(client, 'video')?.enabled).toBe(true);
    expect(master.canUserShareVideo(LOCAL_USER_ID)).toBe(true);
  });

  it('a user hidden before connecting never opens the camera', async () => {
    const { master, client } = av({ settings: { users: { [LOCAL_USER_ID]: { hidden: true } } } });
    expect(await master.connect()).toBe(true);
    await flush(20);
    expect(gum()).toHaveBeenCalledTimes(1);
    expect(gum().mock.calls[0]?.[0].video).toBe(false);
    expect(localProducer('video')).toBeUndefined();
    expect(client.isVideoEnabled()).toBe(true);
  });

  it('repeated show requests open the camera once', async () => {
    const { master, client, settings } = av();
    await master.connect();
    await flush(20);
    settings.set('client', `users.${LOCAL_USER_ID}.hidden`, true);
    await until(() => localProducer('video') === undefined);
    settings.set('client', `users.${LOCAL_USER_ID}.hidden`, false);
    client.toggleVideo(true);
    client.toggleVideo(true);
    await until(() => localProducer('video') !== undefined);
    await flush(20);
    expect(gum()).toHaveBeenCalledTimes(2);
    expect(client.localStream?.getVideoTracks()).toHaveLength(1);
    expect(sfu.producersOf(LOCAL_USER_ID).filter((p) => p.kind === 'video')).toHaveLength(1);
  });

  it('a device change re-captures and swaps the track into the existing producer (replaceTrack)', async () => {
    const { master, client, core, settings } = av({ settings: { audioSrc: 'mic-1' } });
    await master.connect();
    await flush(20);
    const producer = core.getProducer('mic');
    const oldTrack = client.localStream?.getAudioTracks()[0];
    const producesBefore = sfu.requests('produce').length;

    settings.set('client', 'audioSrc', 'mic-2');
    await until(() => gum().mock.calls.length === 2);
    await flush(20);

    expect(gum().mock.calls[1]?.[0].audio).toEqual({ deviceId: { ideal: 'mic-2' } });
    expect(oldTrack?.readyState).toBe('ended');
    expect(core.getProducer('mic')).toBe(producer);
    expect(producer?.track).toBe(client.localStream?.getAudioTracks()[0]);
    expect(producer?.track).not.toBe(oldTrack);
    expect(sfu.requests('produce')).toHaveLength(producesBefore);
    // Voice detection is re-armed on the new levels stream.
    expect(master._initializeUserVoiceDetection).toHaveBeenLastCalledWith('ptt');
  });

  it('turning the microphone off closes the mic producer and tells the server', async () => {
    const { master, settings } = av({ settings: { voiceMode: 'always' } });
    await master.connect();
    await flush(20);
    const micId = localProducer('audio')?.id;
    settings.set('client', 'audioSrc', 'disabled');
    await until(() => sfu.requests('closeProducer').length === 1);
    expect(sfu.requests('closeProducer')[0]?.producerId).toBe(micId);
    expect(gum().mock.calls[1]?.[0].audio).toBe(false);
    expect(localProducer('audio')).toBeUndefined();
    expect(localProducer('video')).toBeDefined();
  });

  it('respects the world A/V mode: video-only never opens the microphone', async () => {
    const { master } = av({ settings: { mode: AVSettings.AV_MODES.VIDEO } });
    expect(await master.connect()).toBe(true);
    await flush(20);
    expect(gum().mock.calls[0]?.[0].audio).toBe(false);
    expect(localProducer('audio')).toBeUndefined();
    expect(localProducer('video')).toBeDefined();
  });

  it('tells the other users its audio/video state after connecting', async () => {
    const { master } = av({ settings: { voiceMode: 'always' } });
    const user = env.game.user;
    user.broadcastActivity.mockClear();
    await master.connect();
    expect(user.broadcastActivity).toHaveBeenCalledWith({ av: { muted: false, hidden: false } });
  });
});

describe('remote users', () => {
  it("a remote user's tracks become one MediaStream for the camera views", async () => {
    const { master, client } = av();
    await master.connect();
    const remote = await remotePeer();
    await remote.startLocalAudio(audioTrack());
    await remote.startLocalVideo(videoTrack());
    await until(
      () => (client.getMediaStreamForUser(REMOTE_USER_ID)?.getTracks().length ?? 0) === 2,
    );

    const stream = client.getMediaStreamForUser(REMOTE_USER_ID);
    expect(stream?.getAudioTracks()).toHaveLength(1);
    expect(stream?.getAudioTracks()[0]?.readyState).toBe('live');
    expect(stream?.getVideoTracks()).toHaveLength(1);
    expect(client.getLevelsStreamForUser(REMOTE_USER_ID)?.getAudioTracks()).toHaveLength(1);
    expect(client.getConnectedUsers().sort()).toEqual([LOCAL_USER_ID, REMOTE_USER_ID]);
  });

  describe('camera tiles follow the SFU room, not the active users (#188)', () => {
    it('a headless active user gets no tile; a player without media does, until they leave', async () => {
      const { master, client } = av();
      await master.connect();
      // REMOTE_USER_ID is active in Foundry but not in the SFU room.
      expect(env.game.users.get(REMOTE_USER_ID)?.active).toBe(true);
      expect(client.getConnectedUsers()).toEqual([LOCAL_USER_ID]);

      master.render?.mockClear();
      const remote = await remotePeer();
      await until(() => client.getConnectedUsers().includes(REMOTE_USER_ID));
      expect(sfu.producersOf(REMOTE_USER_ID)).toHaveLength(0);
      await until(() => (master.render?.mock.calls.length ?? 0) > 0);

      master.render?.mockClear();
      remote.disconnect();
      await until(() => !client.getConnectedUsers().includes(REMOTE_USER_ID));
      await until(() => (master.render?.mock.calls.length ?? 0) > 0);
    });

    it('a player already in the room without media has a tile right after connecting', async () => {
      await remotePeer();
      const { master, client } = av();
      await master.connect();
      expect(client.getConnectedUsers().sort()).toEqual([LOCAL_USER_ID, REMOTE_USER_ID]);
    });

    it('a user in the room who is not active in Foundry gets no tile', async () => {
      const { core } = createCore({ sfu, userId: 'unknown-user' });
      cleanup.push(() => core.disconnect());
      await core.connect();
      const { master, client } = av();
      await master.connect();
      expect(client.transport.roomUserIds?.has('unknown-user')).toBe(true);
      expect(client.getConnectedUsers()).toEqual([LOCAL_USER_ID]);
    });

    it('tiles stay through a reconnect, and users who left meanwhile are dropped after it', async () => {
      const remote = await remotePeer();
      const { master, client } = av();
      await master.connect();
      sfu.lastSocket.serverClose(1006);
      expect(client.transport.isReconnecting).toBe(true);
      expect(client.getConnectedUsers()).toContain(REMOTE_USER_ID);
      remote.disconnect();
      await until(() => client.isConnected);
      expect(client.getConnectedUsers()).toEqual([LOCAL_USER_ID]);
    });

    it('an SFU that does not report the room falls back to a tile per active user', async () => {
      sfu = new FakeSfu({ token: TOKEN, withoutPresence: true });
      const { master, client } = av();
      await master.connect();
      expect(client.transport.roomUserIds).toBeNull();
      expect(client.getConnectedUsers().sort()).toEqual([LOCAL_USER_ID, REMOTE_USER_ID]);
    });
  });

  it('re-renders through AVMaster#render when remote tracks arrive', async () => {
    const { master } = av();
    expect(master.render).toBeTypeOf('function');
    await master.connect();
    master.render?.mockClear();
    const remote = await remotePeer();
    await remote.startLocalAudio(audioTrack());
    await until(() => (master.render?.mock.calls.length ?? 0) > 0);
  });

  it('defensive fallback: re-renders through ui.webrtc when a master lacks render()', async () => {
    const { master } = av({ master: { omitRender: true } });
    expect(master.render).toBeUndefined();
    await master.connect();
    env.cameraViews.render.mockClear();
    const remote = await remotePeer();
    await remote.startLocalAudio(audioTrack());
    await until(() => env.cameraViews.render.mock.calls.length > 0);
  });

  it('"mute all" and the output device, changed through AVSettings, re-render and reach the remote tile', async () => {
    const { master, client, settings } = av();
    await master.connect();
    const remote = await remotePeer();
    await remote.startLocalAudio(audioTrack());
    await until(() => client.getMediaStreamForUser(REMOTE_USER_ID) !== null);

    const video = document.createElement('video');
    const setSinkId = vi.fn(async (id: string) => {
      Object.defineProperty(video, 'sinkId', { configurable: true, value: id });
    });
    Object.defineProperty(video, 'sinkId', { configurable: true, value: '' });
    Object.defineProperty(video, 'setSinkId', { configurable: true, value: setSinkId });
    env.cameraViews.videos.set(REMOTE_USER_ID, video);
    await client.setUserVideo(REMOTE_USER_ID, video);
    expect(video.muted).toBe(false);
    setSinkId.mockClear();

    // The AVMaster double only forwards the change: the client must
    // re-render for these itself.
    settings.set('client', 'muteAll', true);
    await until(() => video.muted === true);
    settings.set('client', 'muteAll', false);
    await until(() => video.muted === false);

    settings.set('client', 'audioSink', 'speaker-2');
    await until(() => setSinkId.mock.calls.length > 0);
    expect(setSinkId).toHaveBeenCalledTimes(1);
    expect(setSinkId).toHaveBeenCalledWith('speaker-2');
    // Already routed there: no second setSinkId on the next render.
    await client.setUserVideo(REMOTE_USER_ID, video);
    expect(setSinkId).toHaveBeenCalledTimes(1);
  });

  it('setUserVideo attaches the stream, mutes local playback, honours muteAll and marks paused remote video', async () => {
    const { master, client, settings } = av();
    await master.connect();
    const remote = await remotePeer();
    await remote.startLocalVideo(videoTrack(), { paused: true });
    await until(() => client.getMediaStreamForUser(REMOTE_USER_ID) !== null);

    const remoteVideo = document.createElement('video');
    await client.setUserVideo(REMOTE_USER_ID, remoteVideo);
    expect(remoteVideo.srcObject).toBe(client.getMediaStreamForUser(REMOTE_USER_ID));
    expect(remoteVideo.muted).toBe(false);
    expect(remoteVideo.dataset.mediasoupVideoPaused).toBe('true');

    settings.client.muteAll = true;
    await client.setUserVideo(REMOTE_USER_ID, remoteVideo);
    expect(remoteVideo.muted).toBe(true);

    const localVideo = document.createElement('video');
    await client.setUserVideo(LOCAL_USER_ID, localVideo);
    expect(localVideo.srcObject).toBe(client.localStream);
    expect(localVideo.muted).toBe(true);
  });

  it('producerResumed clears the paused marker on the rendered tile without replacing the stream', async () => {
    const { master, client } = av();
    await master.connect();
    const remote = await remotePeer();
    await remote.startLocalVideo(videoTrack(), { paused: true });
    await until(() => client.getMediaStreamForUser(REMOTE_USER_ID) !== null);
    const video = document.createElement('video');
    await client.setUserVideo(REMOTE_USER_ID, video);
    env.cameraViews.videos.set(REMOTE_USER_ID, video);
    const stream = client.getMediaStreamForUser(REMOTE_USER_ID);

    remote.resumeProducer('webcam');
    await until(() => video.dataset.mediasoupVideoPaused === undefined);
    expect(client.isRemoteProducerPaused(REMOTE_USER_ID, 'video')).toBe(false);
    expect(client.getMediaStreamForUser(REMOTE_USER_ID)).toBe(stream);
    env.cameraViews.videos.clear();
  });

  it('a closed remote producer removes that user from the streams', async () => {
    const { master, client } = av();
    await master.connect();
    const remote = await remotePeer();
    await remote.startLocalAudio(audioTrack());
    await until(() => client.getMediaStreamForUser(REMOTE_USER_ID) !== null);
    remote.stopLocalAudio(true);
    await until(() => client.getMediaStreamForUser(REMOTE_USER_ID) === null);
    expect(client.getLevelsStreamForUser(REMOTE_USER_ID)).toBeNull();
  });
});

describe('voice mode changes mid-session', () => {
  it('ptt -> always -> activity -> ptt re-arms the broadcast, the speaking state and voice detection', async () => {
    const { master, client, settings } = av({ settings: { voiceMode: 'ptt' } });
    await master.connect();
    await flush(20);
    expect(localProducer('audio')?.paused).toBe(true);
    expect(master.broadcasting).toBe(false);
    const lastMode = () => master._initializeUserVoiceDetection.mock.lastCall?.[0];

    // ptt -> always: live at once; the client asks AVMaster to broadcast and
    // restarts voice detection for the new mode.
    master.broadcast.mockClear();
    master._initializeUserVoiceDetection.mockClear();
    settings.set('client', 'voice.mode', 'always');
    await until(() => localProducer('audio')?.paused === false);
    expect(master.broadcast).toHaveBeenLastCalledWith(true);
    expect(master.broadcasting).toBe(true);
    expect(lastMode()).toBe('always');
    // Restarting detection clears the speaking indicator; the client must
    // set it back to the broadcast state.
    expect(env.cameraViews.speaking.get(LOCAL_USER_ID)).toBe(true);

    // always -> activity: paused until speech, and detection listens on the
    // client's levels stream, whose track stays enabled while paused.
    master.broadcast.mockClear();
    env.audio.startLevelReports.mockClear();
    settings.set('client', 'voice.mode', 'activity');
    await until(() => localProducer('audio')?.paused === true);
    expect(master.broadcast).toHaveBeenLastCalledWith(false);
    expect(master.broadcasting).toBe(false);
    expect(lastMode()).toBe('activity');
    expect(env.cameraViews.speaking.get(LOCAL_USER_ID)).toBe(false);
    const [id, stream] = env.audio.startLevelReports.mock.lastCall ?? [];
    expect(id).toBe(LOCAL_USER_ID);
    expect(stream).toBe(client.getLevelsStreamForUser(LOCAL_USER_ID));
    expect(stream?.getAudioTracks().some((t: MediaStreamTrack) => t.enabled)).toBe(true);

    // The double's level handler (a plain threshold) turns the broadcast on
    // and off; the client follows through toggleBroadcast.
    const handler = env.audio.levelHandlers.get(LOCAL_USER_ID);
    expect(handler).toBeTypeOf('function');
    handler?.(VOICE_THRESHOLD_DB + 30);
    await until(() => localProducer('audio')?.paused === false);
    expect(localTrack(client, 'audio')?.enabled).toBe(true);
    handler?.(VOICE_THRESHOLD_DB - 40);
    await until(() => localProducer('audio')?.paused === true);
    expect(localTrack(client, 'audio')?.enabled).toBe(false);

    // activity -> ptt: silent until the key (AVMaster#broadcast) is pressed.
    settings.set('client', 'voice.mode', 'ptt');
    await until(() => lastMode() === 'ptt');
    expect(localProducer('audio')?.paused).toBe(true);
    master.broadcast(true);
    await until(() => localProducer('audio')?.paused === false);
    master.broadcast(false);
    await until(() => localProducer('audio')?.paused === true);
  });
});

describe('failures and teardown', () => {
  it('a transport-creation failure leaves the client disconnected and never opens the camera or microphone', async () => {
    sfu.override({ type: 'createWebRtcTransport', error: 'no transport' });
    const { master, client } = av();
    expect(await master.connect()).toBe(false);
    expect(client.isConnected).toBe(false);
    expect(gum()).not.toHaveBeenCalled();
    expect(client.localStream).toBeNull();
    expect(env.notifications.error).toHaveBeenCalledWith(
      expect.stringContaining('Could not connect to the MediaSoup server: no transport'),
      undefined,
    );
    await flush(80);
    expect(sfu.sockets).toHaveLength(1);
  });

  it('a wrong server URL scheme is refused before any socket opens', async () => {
    const { master } = av({ serverUrl: 'https://sfu.test' });
    expect(await master.connect()).toBe(false);
    expect(sfu.sockets).toHaveLength(0);
    expect(env.notifications.error).toHaveBeenCalledWith(
      'MediaSoupVTT: Invalid MediaSoup server URL "https://sfu.test". Use a ws:// or wss:// address.',
      undefined,
    );
  });

  it('an unparseable server URL is refused before any socket opens, with a localized error', async () => {
    const { master, client } = av({ serverUrl: 'not-a-url' });
    expect(await master.connect()).toBe(false);
    expect(client.isConnected).toBe(false);
    expect(sfu.sockets).toHaveLength(0);
    expect(gum()).not.toHaveBeenCalled();
    expect(env.notifications.error).toHaveBeenCalledTimes(1);
    expect(env.notifications.error).toHaveBeenCalledWith(
      'MediaSoupVTT: Invalid MediaSoup server URL "not-a-url". Use a ws:// or wss:// address.',
      undefined,
    );
  });

  it('an empty server URL is refused before any socket opens, with a "not configured" warning', async () => {
    const { master, client } = av({ serverUrl: '' });
    expect(await master.connect()).toBe(false);
    expect(client.isConnected).toBe(false);
    expect(sfu.sockets).toHaveLength(0);
    expect(gum()).not.toHaveBeenCalled();
    // A missing URL is a setup step, not a fault: a warning, not an error.
    expect(env.notifications.error).not.toHaveBeenCalled();
    expect(env.notifications.warn).toHaveBeenCalledWith(
      'MediaSoupVTT: MediaSoup server URL not configured. Please set it in module settings.',
      undefined,
    );
  });

  it('when neither the camera nor the microphone can be opened it warns, stays connected and produces nothing', async () => {
    mediaFakes().failKinds.add('audio').add('video');
    const { master, client } = av({ settings: { voiceMode: 'always' } });
    expect(await master.connect()).toBe(true);
    await flush(20);
    // Both together, then each alone.
    expect(gum()).toHaveBeenCalledTimes(3);
    expect(client.isConnected).toBe(true);
    expect(client.localStream).toBeNull();
    expect(sfu.producersOf(LOCAL_USER_ID)).toHaveLength(0);
    expect(sfu.requests('produce')).toHaveLength(0);
    expect(env.notifications.warn).toHaveBeenCalledWith(
      expect.stringContaining('Could not access your camera or microphone: No camera'),
      undefined,
    );
  });

  it('when only the camera fails it falls back to audio only and sends the microphone without a warning', async () => {
    mediaFakes().failKinds.add('video');
    const { master, client } = av({ settings: { voiceMode: 'always' } });
    expect(await master.connect()).toBe(true);
    await flush(20);
    expect(gum().mock.calls.map(([c]) => [Boolean(c.audio), Boolean(c.video)])).toEqual([
      [true, true],
      [true, false],
    ]);
    expect(client.isAudioEnabled()).toBe(true);
    expect(client.isVideoEnabled()).toBe(false);
    expect(localProducer('audio')?.paused).toBe(false);
    expect(localProducer('video')).toBeUndefined();
    expect(env.notifications.warn).not.toHaveBeenCalledWith(
      expect.stringContaining('Could not access your camera or microphone'),
      undefined,
    );
  });

  it('disconnect releases the devices, drops remote streams and reports the disconnection', async () => {
    const { master, client } = av();
    await master.connect();
    const remote = await remotePeer();
    await remote.startLocalAudio(audioTrack());
    await until(() => client.getMediaStreamForUser(REMOTE_USER_ID) !== null);
    const tracks = client.localStream?.getTracks() ?? [];
    expect(tracks.length).toBe(2);

    expect(await master.disconnect()).toBe(true);
    expect(tracks.every((t) => t.readyState === 'ended')).toBe(true);
    expect(client.localStream).toBeNull();
    expect(client.getMediaStreamForUser(REMOTE_USER_ID)).toBeNull();
    expect(client.getConnectedUsers()).toEqual([LOCAL_USER_ID]);
    expect(sfu.producersOf(LOCAL_USER_ID)).toHaveLength(0);
    expect(await client.disconnect()).toBe(false);
  });

  it('recovers from a signaling loss by itself, without AVMaster#reestablish', async () => {
    const { master, client } = av({ settings: { voiceMode: 'always' } });
    await master.connect();
    await flush(20);
    sfu.sockets[0]?.serverClose(1006);
    await until(() => env.notifications.warn.mock.calls.length > 0);
    await until(() => client.isConnected && sfu.producersOf(LOCAL_USER_ID).length === 2);
    expect(master.reestablish).not.toHaveBeenCalled();
    expect(env.notifications.info).toHaveBeenCalledWith(
      expect.stringContaining('Reconnected to the MediaSoup server.'),
      undefined,
    );
  });

  it('tells the user when it gives up reconnecting, and drops the remote streams', async () => {
    const { master, client } = av();
    await master.connect();
    const remote = await remotePeer();
    await remote.startLocalAudio(audioTrack());
    await until(() => client.getMediaStreamForUser(REMOTE_USER_ID) !== null);
    sfu.override({ type: 'authenticate', error: 'Room is full', times: 100 });
    sfu.sockets[0]?.serverClose(1006);
    await until(() => env.notifications.error.mock.calls.length > 0, 3000);
    expect(env.notifications.error).toHaveBeenCalledWith(expect.stringContaining('Room is full'), {
      permanent: true,
    });
    expect(client.getMediaStreamForUser(REMOTE_USER_ID)).toBeNull();
    expect(client.getLevelsStreamForUser(REMOTE_USER_ID)).toBeNull();
  });

  it('says so when a newer session of the same user takes over', async () => {
    const { master, client } = av();
    await master.connect();
    env.notifications.warn.mockClear();
    sfu.sockets[0]?.serverClose(4001, 'Replaced');
    expect(env.notifications.warn).toHaveBeenCalledExactlyOnceWith(
      expect.stringContaining('newer session'),
      undefined,
    );
    expect(env.notifications.error).not.toHaveBeenCalled();
    expect(client.isConnected).toBe(false);
  });

  it('captures again when a device disappears', async () => {
    const { master, client } = av({ settings: { voiceMode: 'always' } });
    await master.connect();
    await flush(20);
    const mic = localTrack(client, 'audio');
    (mic as any).remoteStop();
    await until(() => gum().mock.calls.length === 2);
    await flush(20);
    expect(localTrack(client, 'audio')).not.toBe(mic);
    expect(localTrack(client, 'audio')?.readyState).toBe('live');
    expect(client.transport.getProducer('mic')?.track).toBe(localTrack(client, 'audio'));
  });

  it('warns, and counts as muted, when the microphone cannot be opened again on unmute', async () => {
    const { master, client, settings } = av();
    await master.connect();
    await flush(20);
    settings.set('client', `users.${LOCAL_USER_ID}.muted`, true);
    await until(() => localProducer('audio') === undefined);
    await flush(20);
    mediaFakes().failKinds.add('audio');
    settings.set('client', `users.${LOCAL_USER_ID}.muted`, false);
    await until(() => env.notifications.warn.mock.calls.length > 0);
    expect(env.notifications.warn).toHaveBeenCalledWith(
      expect.stringContaining('Could not access your camera or microphone: No microphone'),
      undefined,
    );
    expect(client.isAudioEnabled()).toBe(false);
    expect(client.isVideoEnabled()).toBe(true);
  });

  it('stops tracks that arrive after a disconnect', async () => {
    const { master, client } = av();
    mediaFakes().delayMs = 30;
    try {
      const before = mediaFakes().created.length;
      const connecting = master.connect();
      await until(() => gum().mock.calls.length === 1);
      await client.disconnect();
      expect(await connecting).toBe(false);
      await flush(50);
      const late = mediaFakes().created.slice(before);
      expect(late.map((t) => t.readyState)).toEqual(['ended', 'ended']);
      expect(client.localStream).toBeNull();
    } finally {
      mediaFakes().delayMs = 0;
    }
  });

  it('destroy() leaves the room, frees the devices and ignores later hooks', async () => {
    const { master, client } = av();
    await master.connect();
    const tracks = client.localStream?.getTracks() ?? [];
    client.destroy();
    expect(client.isConnected).toBe(false);
    expect(tracks.map((t) => t.readyState)).toEqual(['ended', 'ended']);
    const render = vi.spyOn(client, 'render');
    (globalThis as any).Hooks.callAll('userConnected', { id: REMOTE_USER_ID }, true);
    client.transport.emit('roomUsersChanged' as never, undefined as never);
    expect(render).not.toHaveBeenCalled();
  });
});

describe('users joining and leaving the world', () => {
  it('a newcomer is told our audio/video state; leaving, or our own join, only redraws', async () => {
    const { master, client } = av();
    const { broadcastActivity } = env.game.user;
    (globalThis as any).Hooks.callAll('userConnected', { id: REMOTE_USER_ID }, true);
    broadcastActivity.mockClear();
    (globalThis as any).Hooks.callAll('userConnected', { id: REMOTE_USER_ID }, true);
    // Not connected yet: nothing to tell.
    expect(broadcastActivity).not.toHaveBeenCalled();

    await master.connect();
    await flush(20);
    broadcastActivity.mockClear();
    const render = vi.spyOn(client, 'render');
    (globalThis as any).Hooks.callAll('userConnected', { id: REMOTE_USER_ID }, true);
    expect(broadcastActivity).toHaveBeenCalledExactlyOnceWith({
      av: { muted: false, hidden: false },
    });
    (globalThis as any).Hooks.callAll('userConnected', { id: REMOTE_USER_ID }, false);
    (globalThis as any).Hooks.callAll('userConnected', { id: LOCAL_USER_ID }, true);
    expect(broadcastActivity).toHaveBeenCalledTimes(1);
    expect(render).toHaveBeenCalledTimes(3);
  });
});

describe('changedKeys', () => {
  it('lists the dotted path of every leaf, and of empty objects', () => {
    const changed = {
      client: { voice: { mode: 'ptt' }, users: {} },
      world: { list: [1] },
      x: null,
    };
    expect([...changedKeys(changed)].sort()).toEqual([
      'client.users',
      'client.voice.mode',
      'world.list',
      'x',
    ]);
  });
});
