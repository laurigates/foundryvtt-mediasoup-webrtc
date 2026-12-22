/**
 * SFU load test: open rooms of peers that all send microphone and camera and
 * all receive each other, then record what the server used and what the peers
 * received. One step per entry of LOAD_STEPS; results go to stdout and to
 * test-results/load/.
 *
 * Every peer runs the real module bundle in Chromium. Decoding N-1 videos in
 * each of N browsers would exhaust the machine long before the SFU, so only
 * the first LOAD_VIEWERS peers of each room decode. The others receive the
 * same packets (their loss, jitter and round trip count) and drop them before
 * the decoder.
 */

import { type Browser, expect, test } from '@playwright/test';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startSite } from '../sfu/global-setup.js';
import { openPeer, type Peer } from '../sfu/support/peer.js';
import { REPO_ROOT, type SfuHandle, startSfu } from '../sfu/support/sfu-server.js';
import { measureServer, type ServerLoad } from './process-stats.js';

interface Step {
  rooms: number;
  peers: number;
}

/** "4,8,2x6" -> one room of 4, one room of 8, two rooms of 6. */
function parseSteps(spec: string): Step[] {
  return spec.split(',').map((entry) => {
    const match = /^(?:(\d+)x)?(\d+)$/.exec(entry.trim());
    const step = { rooms: Number(match?.[1] ?? 1), peers: Number(match?.[2]) };
    if (!match || step.rooms < 1 || step.peers < 2) {
      throw new Error(`LOAD_STEPS: "${entry}" is not <peers> or <rooms>x<peers> with peers >= 2.`);
    }
    return step;
  });
}

const STEPS = parseSteps(process.env.LOAD_STEPS ?? '2,4,6,8,10');
const VIEWERS = Number(process.env.LOAD_VIEWERS ?? 1);
const WARMUP_MS = Number(process.env.LOAD_WARMUP ?? 15) * 1000;
const SAMPLE_MS = Number(process.env.LOAD_SECONDS ?? 20) * 1000;
const WORKERS = process.env.LOAD_WORKERS ?? '1';
/** WebRTC sockets of one Chromium share a process, so spread the peers. */
const PEERS_PER_BROWSER = 4;
/** Also the config's `outputDir`, so Playwright empties it before each run. */
const OUT_DIR = path.join(REPO_ROOT, 'test-results/load');

/** Cumulative counters of one peer. */
interface Counters {
  at: number;
  consumers: number;
  received: number;
  lost: number;
  bytesReceived: number;
  /** Bytes received per stream, by stats id. */
  streams: Record<string, number>;
  bytesSent: number;
  videoStreams: number;
  framesDecoded: number;
  freezes: number;
  /** Highest current jitter over the received streams, in seconds. */
  jitter: number;
  /** Current round trip to the SFU, in seconds. */
  rtt: number;
}

interface Result extends Step, ServerLoad {
  consumers: number;
  inMbps: number;
  outMbps: number;
  lossPercent: number;
  jitterMs: number;
  rttMs: number;
  sentFps: number;
  viewerFps: number;
  freezes: number;
}

/**
 * Receive without decoding: drop every encoded frame, and do not negotiate
 * PLI/FIR, or the receiver would keep asking the senders for key frames.
 */
function receiveOnly(): void {
  const code = 'onrtctransform = (e) => e.transformer.readable.pipeTo(new WritableStream());';
  const worker = new Worker(URL.createObjectURL(new Blob([code])));
  const Native = window.RTCPeerConnection;
  window.RTCPeerConnection = class extends Native {
    constructor(config?: RTCConfiguration) {
      super(config);
      this.addEventListener('track', ({ receiver }) => {
        receiver.transform = new RTCRtpScriptTransform(worker);
      });
    }
    override setRemoteDescription(description: RTCSessionDescriptionInit): Promise<void> {
      // Only an offer describes streams this peer receives.
      if (description.type !== 'offer') return super.setRemoteDescription(description);
      const sdp = description.sdp?.replace(/^a=rtcp-fb:\S+ (?:nack pli|ccm fir)\r\n/gm, '');
      return super.setRemoteDescription({ type: 'offer', sdp });
    }
  };
}

function counters(peer: Peer): Promise<Counters> {
  return peer.page.evaluate(async () => {
    const t = window.game.webrtc.client.transport;
    const total = {
      at: performance.now(),
      consumers: [...t.consumers.values()].filter(
        (c: { closed: boolean; track: MediaStreamTrack }) =>
          !c.closed && c.track.readyState === 'live',
      ).length,
      received: 0,
      lost: 0,
      bytesReceived: 0,
      streams: {} as Record<string, number>,
      bytesSent: 0,
      videoStreams: 0,
      framesDecoded: 0,
      freezes: 0,
      jitter: 0,
      rtt: 0,
    };
    for (const s of (await t.recvTransport.getStats()).values()) {
      if (s.type === 'inbound-rtp') {
        // The server's bandwidth probes arrive as an extra video stream that
        // carries no media; counting it would fake loss and halve the fps.
        if (s.mid === 'probator') continue;
        total.received += s.packetsReceived ?? 0;
        total.lost += s.packetsLost ?? 0;
        total.bytesReceived += s.bytesReceived ?? 0;
        total.streams[s.id] = s.bytesReceived ?? 0;
        total.jitter = Math.max(total.jitter, s.jitter ?? 0);
        if (s.kind === 'video') {
          total.videoStreams += 1;
          total.framesDecoded += s.framesDecoded ?? 0;
          total.freezes += s.freezeCount ?? 0;
        }
      } else if (s.type === 'candidate-pair' && s.nominated) {
        total.rtt = Math.max(total.rtt, s.currentRoundTripTime ?? 0);
      }
    }
    for (const s of (await t.sendTransport.getStats()).values()) {
      if (s.type === 'outbound-rtp') total.bytesSent += s.bytesSent ?? 0;
    }
    return total;
  });
}

/** Frames per second each peer's camera encoder sends. */
async function sentFrames(peers: Peer[]): Promise<number> {
  const frames = await Promise.all(
    peers.map((peer) =>
      peer.page.evaluate(async () => {
        const { sendTransport } = window.game.webrtc.client.transport;
        for (const s of (await sendTransport.getStats()).values()) {
          if (s.type === 'outbound-rtp' && s.kind === 'video') return s.framesSent ?? 0;
        }
        return 0;
      }),
    ),
  );
  return frames.reduce((a: number, b: number) => a + b, 0);
}

const sum = (values: number[]) => values.reduce((a, b) => a + b, 0);

async function sample(sfu: SfuHandle, step: Step, peers: Peer[]): Promise<Result> {
  const framesBefore = await sentFrames(peers);
  const before = await Promise.all(peers.map(counters));
  const finish = measureServer(sfu.pid);
  await new Promise((resolve) => setTimeout(resolve, SAMPLE_MS));
  const load = finish();
  const after = await Promise.all(peers.map(counters));
  const framesAfter = await sentFrames(peers);

  // A total hides a peer that receives nothing, so check every stream.
  const flowing = after.map((b, i) => {
    const start = (before[i] as Counters).streams;
    return Object.entries(b.streams).filter(([id, bytes]) => bytes > (start[id] ?? 0)).length;
  });
  expect(flowing, 'streams that carry media, per peer').toEqual(
    peers.map(() => (step.peers - 1) * 2),
  );

  const deltas = after.map((b, i) => {
    const a = before[i] as Counters;
    return {
      seconds: (b.at - a.at) / 1000,
      received: b.received - a.received,
      lost: Math.max(0, b.lost - a.lost),
      bytesReceived: b.bytesReceived - a.bytesReceived,
      bytesSent: b.bytesSent - a.bytesSent,
      videoStreams: b.videoStreams,
      framesDecoded: b.framesDecoded - a.framesDecoded,
      freezes: b.freezes - a.freezes,
    };
  });
  const seconds = sum(deltas.map((d) => d.seconds)) / deltas.length;
  const lost = sum(deltas.map((d) => d.lost));
  const viewers = deltas.filter((_, i) => i % step.peers < VIEWERS);
  return {
    ...step,
    ...load,
    consumers: sum(after.map((c) => c.consumers)),
    inMbps: (sum(deltas.map((d) => d.bytesSent)) * 8) / seconds / 1e6,
    outMbps: (sum(deltas.map((d) => d.bytesReceived)) * 8) / seconds / 1e6,
    lossPercent: (lost / (lost + sum(deltas.map((d) => d.received)))) * 100,
    jitterMs: Math.max(...after.map((c) => c.jitter)) * 1000,
    rttMs: Math.max(...after.map((c) => c.rtt)) * 1000,
    sentFps: (framesAfter - framesBefore) / seconds / peers.length,
    viewerFps:
      sum(viewers.map((d) => d.framesDecoded)) / seconds / sum(viewers.map((d) => d.videoStreams)),
    freezes: sum(viewers.map((d) => d.freezes)),
  };
}

const COLUMNS: Array<[string, (r: Result) => string]> = [
  ['Rooms x peers', (r) => `${r.rooms} x ${r.peers}`],
  ['Consumers', (r) => String(r.consumers)],
  ['In / out Mbit/s', (r) => `${r.inMbps.toFixed(1)} / ${r.outMbps.toFixed(1)}`],
  ['Server CPU', (r) => `${r.cpuPercent.toFixed(0)}%`],
  ['Busiest thread', (r) => `${r.busiestThreadPercent.toFixed(0)}%`],
  ['Server RSS', (r) => `${r.rssMiB.toFixed(0)} MiB`],
  ['Loss', (r) => `${r.lossPercent.toFixed(2)}%`],
  ['Max jitter', (r) => `${r.jitterMs.toFixed(0)} ms`],
  ['Max RTT', (r) => `${r.rttMs.toFixed(0)} ms`],
  ['Sent / viewed fps', (r) => `${r.sentFps.toFixed(0)} / ${r.viewerFps.toFixed(0)}`],
  ['Freezes', (r) => String(r.freezes)],
  ['Host CPU', (r) => `${r.hostCpuPercent.toFixed(0)}%`],
];

function markdown(results: Result[]): string {
  const row = (cells: string[]) => `| ${cells.join(' | ')} |`;
  return [
    row(COLUMNS.map(([name]) => name)),
    row(COLUMNS.map(() => '---')),
    ...results.map((r) => row(COLUMNS.map(([, cell]) => cell(r)))),
  ].join('\n');
}

/**
 * One file per step: Playwright starts a new worker after a failed step, so
 * results kept in memory would lose the steps before it.
 */
const stepFile = (step: Step) => path.join(OUT_DIR, `${step.rooms}x${step.peers}.json`);

const hardware = `${os.cpus()[0]?.model ?? 'unknown CPU'}, ${os.cpus().length} CPUs, ${(os.totalmem() / 2 ** 30).toFixed(0)} GiB`;

let site: Awaited<ReturnType<typeof startSite>>;

test.beforeAll(async () => {
  site = await startSite();
});

test.afterAll(async () => {
  await site?.close();
  const results = STEPS.map(stepFile)
    .filter((file) => existsSync(file))
    .map((file) => JSON.parse(readFileSync(file, 'utf8')) as Result);
  if (results.length === 0) return;
  const table = markdown(results);
  writeFileSync(path.join(OUT_DIR, 'results.md'), `${hardware}\n\n${table}\n`);
  writeFileSync(path.join(OUT_DIR, 'results.json'), JSON.stringify({ hardware, results }, null, 2));
  console.log(`\n${hardware}\n\n${table}\n`);
});

for (const step of STEPS) {
  test(`${step.rooms} room(s) of ${step.peers} peers`, async ({ browser, playwright }, info) => {
    // A new server per step, so its memory belongs to this step alone.
    const sfu = await startSfu({
      token: 'load',
      rtcMinPort: 41000,
      rtcMaxPort: 44999,
      logName: 'sfu-load',
      env: {
        MEDIASOUP_NUM_WORKERS: WORKERS,
        MEDIASOUP_MAX_CONNECTIONS: '0',
        MEDIASOUP_MAX_CONNECTIONS_PER_IP: '0',
        RUST_LOG: 'warn',
      },
    });
    const browsers: Browser[] = [browser];
    const peers: Peer[] = [];
    try {
      const count = step.rooms * step.peers;
      while (browsers.length < Math.ceil(count / PEERS_PER_BROWSER)) {
        browsers.push(await playwright.chromium.launch(info.project.use.launchOptions));
      }
      for (let i = 0; i < count; i += 1) {
        const room = Math.floor(i / step.peers);
        const seat = i % step.peers;
        const users = Array.from({ length: step.peers }, (_, n) => `u${n}`);
        const peer = await openPeer(browsers[i % browsers.length] as Browser, `load-${room}`, {
          user: `u${seat}`,
          users,
          sfuUrl: sfu.url,
          token: sfu.token,
          initScript: seat < VIEWERS ? undefined : receiveOnly,
        });
        peers.push(peer);
        expect(await peer.connect(), `room ${room}: u${seat} connects`).toBe(true);
      }

      const expected = count * (step.peers - 1) * 2;
      await expect
        .poll(async () => sum((await Promise.all(peers.map(counters))).map((c) => c.consumers)), {
          message: 'every peer receives the audio and video of every other peer',
          timeout: 60_000,
        })
        .toBe(expected);

      await new Promise((resolve) => setTimeout(resolve, WARMUP_MS));
      const result = await sample(sfu, step, peers);
      mkdirSync(OUT_DIR, { recursive: true });
      writeFileSync(stepFile(step), JSON.stringify(result, null, 2));
      console.log(markdown([result]).split('\n').at(-1));
    } finally {
      await Promise.all(peers.map((peer) => peer.close().catch(() => {})));
      await Promise.all(browsers.slice(1).map((b) => b.close().catch(() => {})));
      await sfu.stop();
    }
  });
}
