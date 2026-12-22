import { test } from './support/peer.js';

test('probe', async ({ peers }) => {
  test.setTimeout(240_000);
  for (let i = 0; i < 10; i += 1) {
    const first = i % 2 === 1;
    const users = [`a${i}`, `b${i}`];
    const open = async (user: string) => {
      const p = await peers({ user, users });
      if (first)
        await p.page.evaluate(async () => {
          (window as any).held = await navigator.mediaDevices.getUserMedia({ audio: true });
        });
      await p.connect();
      return p;
    };
    const a = await open(users[0] as string);
    const b = await open(users[1] as string);
    await b.page.waitForTimeout(8_000);
    const got = await b.inbound(users[0] as string);
    console.log(
      `PROBE ${first ? 'captured-first' : 'plain'} audio=${got.audio?.packetsReceived} video=${got.video?.framesDecoded}`,
    );
    const stats = (await b.webrtcStats()).split('\n').filter((l) => l.startsWith('recv'));
    if (!got.audio?.packetsReceived || i < 2) console.log(`PSTATS ${i}\n${stats.join('\n')}`);
    await a.close();
    await b.close();
  }
});
