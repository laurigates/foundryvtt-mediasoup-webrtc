import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { MediaSoupVTTClient, StateChange } from '../../src/client/MediaSoupVTTClient';
import {
  collectGlossary,
  GLOSSARY_DEBOUNCE_MS,
  GlossaryPublisher,
} from '../../src/client/worldGlossary';

const users = [
  { id: 'gm', isGM: true },
  { id: 'player', isGM: false },
];
const HOVER = 30;
const OWNER_HOVER = 20;

describe('collectGlossary', () => {
  it('takes only actors that a player can see', () => {
    const actors = [
      { name: 'Elara', type: 'character', ownership: { default: 0, player: 3 } },
      { name: 'Volo', type: 'npc', ownership: { default: 1 } },
      { name: 'Secret Villain', type: 'npc', ownership: { default: 0, gm: 3 } },
      { name: 'No Ownership', type: 'npc' },
    ];
    expect(collectGlossary({ users, actors })).toEqual([
      { term: 'Elara', kind: 'character', active: false },
      { term: 'Volo', kind: 'npc', active: false },
    ]);
  });

  it('takes visible tokens of the active scene and scenes in the navigation bar', () => {
    const token = { displayName: HOVER, hidden: false, actor: { type: 'npc' } };
    const scenes = [
      {
        name: 'Ambush at the docks',
        navName: 'Dock Ward',
        navigation: true,
        active: true,
        tokens: [
          { ...token, name: 'Durnan' },
          { ...token, name: 'Lurking Assassin', hidden: true },
          { ...token, name: 'Disguised Doppelganger', displayName: OWNER_HOVER },
        ],
      },
      { name: 'Yawning Portal', navigation: true, tokens: [{ ...token, name: 'Not Here' }] },
      { name: 'Final Lair', navigation: false },
    ];
    expect(collectGlossary({ users, scenes })).toEqual([
      { term: 'Durnan', kind: 'npc', active: true },
      { term: 'Dock Ward', kind: 'place', active: true },
      { term: 'Yawning Portal', kind: 'place', active: false },
    ]);
  });

  it('lists a name once, as active, and stays within the server limits', () => {
    const own = { default: 2 };
    const actors = [
      { name: ' Volo ', type: 'npc', ownership: own },
      { name: 'Two\n lines', type: 'npc', ownership: own },
      { name: 'x'.repeat(81), type: 'npc', ownership: own },
      { name: '  ', type: 'npc', ownership: own },
      ...Array.from({ length: 600 }, (_, i) => ({ name: `Guard ${i}`, ownership: own })),
    ];
    const scenes = [{ active: true, tokens: [{ name: 'Volo', displayName: HOVER }] }];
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
      actors: [{ name: 'Volo', type: 'npc', ownership: { default: 1 } }],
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

  const settle = () => vi.advanceTimersByTime(GLOSSARY_DEBOUNCE_MS);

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
