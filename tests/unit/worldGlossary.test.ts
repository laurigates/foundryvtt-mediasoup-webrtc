import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { MediaSoupVTTClient, StateChange } from '../../src/client/MediaSoupVTTClient';
import {
  collectGlossary,
  GLOSSARY_DELAY_MS,
  GlossaryPublisher,
} from '../../src/client/worldGlossary';

const users = [
  { id: 'gm', isGM: true },
  { id: 'ann', isGM: false, character: { id: 'elara' } },
  { id: 'bob', isGM: false },
];
const LIMITED = { default: 1 };

describe('collectGlossary', () => {
  const terms = (world: Parameters<typeof collectGlossary>[0]) =>
    collectGlossary(world).map((e) => e.term);

  it('takes only actors that every player can see', () => {
    const actors = [
      { id: 'volo', name: 'Volo', type: 'npc', ownership: LIMITED },
      { id: 'both', name: 'Shown To Both', type: 'npc', ownership: { default: 0, ann: 1, bob: 2 } },
      { id: 'one', name: "Ann's Secret Patron", type: 'npc', ownership: { default: 0, ann: 3 } },
      { id: 'not-bob', name: 'Hidden From Bob', type: 'npc', ownership: { default: 1, bob: 0 } },
      { id: 'villain', name: 'Secret Villain', type: 'npc', ownership: { default: 0, gm: 3 } },
      { id: 'none', name: 'No Ownership', type: 'npc' },
    ];
    expect(collectGlossary({ users, actors })).toEqual([
      { term: 'Volo', kind: 'npc', active: false },
      { term: 'Shown To Both', kind: 'npc', active: false },
    ]);
  });

  it('takes the characters of players although only their player owns them', () => {
    const own = { default: 0, ann: 3 };
    const actors = [
      { id: 'elara', name: 'Elara', type: 'character', ownership: own },
      { id: 'backup', name: 'Unplayed Backup', type: 'character', ownership: own },
    ];
    expect(collectGlossary({ users, actors })).toEqual([
      { term: 'Elara', kind: 'character', active: false },
    ]);
  });

  it('goes by the default level when the world has no players', () => {
    const actors = [
      { id: 'a', name: 'Volo', ownership: LIMITED },
      { id: 'b', name: 'Secret Villain', ownership: { default: 0 } },
    ];
    expect(terms({ users: [{ id: 'gm', isGM: true }], actors })).toEqual(['Volo']);
  });

  it('never takes a name from a token, which players may not have found yet', () => {
    const undiscovered = { name: 'Lurking Assassin', actorId: 'assassin', displayName: 50 };
    const scenes = [{ name: 'Docks', active: true, tokens: [undiscovered] }];
    const actors = [{ id: 'assassin', name: 'Assassin Actor', ownership: { default: 0 } }];
    expect(terms({ users, actors, scenes })).toEqual(['Docks']);
  });

  it('marks known actors with a visible token in the active scene', () => {
    const scenes = [
      {
        active: true,
        tokens: [{ actorId: 'durnan' }, { actorId: 'volo', hidden: true }, { actorId: null }],
      },
      { tokens: [{ actorId: 'mirt' }] },
    ];
    const actors = ['volo', 'mirt', 'durnan'].map((id) => ({ id, name: id, ownership: LIMITED }));
    expect(collectGlossary({ users, actors, scenes })).toEqual([
      { term: 'durnan', kind: 'npc', active: true },
      { term: 'volo', kind: 'npc', active: false },
      { term: 'mirt', kind: 'npc', active: false },
    ]);
  });

  it('takes the active scene and the navigation scenes that players see', () => {
    const scenes = [
      { name: 'Yawning Portal', navigation: true, ownership: LIMITED },
      { name: 'GM Only', navigation: true, ownership: { default: 0 } },
      { name: 'Final Lair', navigation: false, ownership: LIMITED },
      { name: 'Ambush at the docks', navName: 'Dock Ward', active: true },
    ];
    expect(collectGlossary({ users, scenes })).toEqual([
      { term: 'Dock Ward', kind: 'place', active: true },
      { term: 'Yawning Portal', kind: 'place', active: false },
    ]);
  });

  it('lists a name once, as active, and stays within the server limits', () => {
    const actor = (id: string, name: string) => ({ id, name, ownership: LIMITED });
    const actors = [
      actor('volo', 'Volo'),
      actor('lines', 'Two\n lines'),
      actor('long', 'x'.repeat(81)),
      actor('blank', '  '),
      ...Array.from({ length: 600 }, (_, i) => actor(`guard${i}`, `Guard ${i}`)),
      actor('volo2', ' Volo '),
    ];
    const scenes = [{ active: true, tokens: [{ actorId: 'volo2' }] }];
    const entries = collectGlossary({ users, actors, scenes });
    expect(entries).toHaveLength(500);
    expect(entries[0]).toEqual({ term: 'Volo', kind: 'npc', active: true });
    expect(entries[1]?.term).toBe('Two lines');
    expect(entries.filter((e) => e.term === 'Volo')).toHaveLength(1);
  });
});

describe('GlossaryPublisher', () => {
  const g = globalThis as unknown as { game: Record<string, unknown> };
  let publisher: GlossaryPublisher;
  let connected: boolean;
  let onState: (change: Pick<StateChange, 'state'>) => void;
  const sendGlossary = vi.fn();

  beforeEach(() => {
    vi.useFakeTimers();
    sendGlossary.mockClear();
    connected = true;
    vi.stubGlobal('game', {
      user: { isGM: true },
      users,
      actors: [{ id: 'volo', name: 'Volo', type: 'npc', ownership: LIMITED }],
      scenes: [],
    });
    publisher = new GlossaryPublisher({
      get isConnected() {
        return connected;
      },
      on: (_event: string, handler: typeof onState) => {
        onState = handler;
        return () => {};
      },
      sendGlossary,
    } as unknown as MediaSoupVTTClient);
  });

  afterEach(() => {
    publisher.close();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  const settle = () => vi.advanceTimersByTime(GLOSSARY_DELAY_MS);

  it('sends once per connection, and again only when the names change', () => {
    onState({ state: 'connected' });
    Hooks.callAll('updateActor');
    settle();
    expect(sendGlossary).toHaveBeenCalledTimes(1);

    // Hit points changed, not names.
    Hooks.callAll('updateActor');
    settle();
    expect(sendGlossary).toHaveBeenCalledTimes(1);

    g.game.actors = [];
    Hooks.callAll('deleteActor');
    settle();
    expect(sendGlossary).toHaveBeenLastCalledWith([]);

    // The server may have forgotten the room.
    onState({ state: 'reconnecting' });
    onState({ state: 'connected' });
    settle();
    expect(sendGlossary).toHaveBeenCalledTimes(3);
  });

  it('is not held back by a steady stream of changes', () => {
    for (let t = 0; t <= GLOSSARY_DELAY_MS; t += 100) {
      Hooks.callAll('updateToken');
      vi.advanceTimersByTime(100);
    }
    expect(sendGlossary).toHaveBeenCalledTimes(1);
  });

  it('stays silent for players, while disconnected and after close', () => {
    g.game.user = { isGM: false };
    onState({ state: 'connected' });
    settle();
    g.game.user = { isGM: true };
    connected = false;
    Hooks.callAll('updateActor');
    settle();
    connected = true;
    Hooks.callAll('updateActor');
    publisher.close();
    settle();
    Hooks.callAll('updateActor');
    settle();
    expect(sendGlossary).not.toHaveBeenCalled();
  });
});
