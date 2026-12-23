/**
 * Camera tiles follow the SFU room, not Foundry's active users: a headless
 * Socket.IO user (an MCP server, a REST bridge) gets none (#188).
 */

import { expect, test } from './support/peer.js';

test('a player without devices gets a tile, a headless active user does not', async ({ peers }) => {
  // The stub world reports every listed user as active; `bridge` never joins.
  const users = ['alice', 'bob', 'bridge'];
  const a = await peers({ user: 'alice', users });
  expect(await a.connect()).toBe(true);
  expect((await a.status()).connectedUsers).toEqual(['alice']);

  const b = await peers({ user: 'bob', users });
  await b.setClientSetting('audioSrc', 'disabled');
  await b.setClientSetting('videoSrc', 'disabled');
  expect(await b.connect()).toBe(true);
  expect((await b.status()).producers).toEqual([]);
  expect((await b.status()).connectedUsers.sort()).toEqual(['alice', 'bob']);

  await expect.poll(async () => (await a.tile('bob')).present).toBe(true);
  expect((await a.tile('bridge')).present).toBe(false);
  expect((await b.tile('bridge')).present).toBe(false);

  await b.close();
  await expect.poll(async () => (await a.tile('bob')).present).toBe(false);
});
