/**
 * The live glossary for Session Scribe (ADR-005): the names of the world's
 * characters and places, so speech-to-text spells them right.
 *
 * Only a GM's client sends it, since only a GM sees the whole world, and only
 * names that players can already see are included: the scribe's phone page is
 * read by a player, so a hidden NPC's name would be a spoiler.
 */

import { log } from '../utils/logger.js';
import type { GlossaryEntry, MediaSoupVTTClient } from './MediaSoupVTTClient.js';

/** CONST.DOCUMENT_OWNERSHIP_LEVELS.LIMITED: the player sees the name. */
const OWNERSHIP_LIMITED = 1;

/** The server's limits (`GLOSSARY_MAX_*` in `server/src/tap.rs`). */
const MAX_ENTRIES = 500;
const MAX_TERM_CHARS = 80;

/**
 * Changes come in bursts (a scene import, a fight), so collect them for this
 * long. Counted from the first change: a steady stream must not hold back the
 * removal of a name.
 */
export const GLOSSARY_DELAY_MS = 2000;

/** Hooks after which the list may differ. */
const HOOKS = [
  'ready',
  'createActor',
  'updateActor',
  'deleteActor',
  'createToken',
  'updateToken',
  'deleteToken',
  'createScene',
  'updateScene',
  'deleteScene',
  'createUser',
  'updateUser',
  'deleteUser',
] as const;

interface Owned {
  /** Level per user id, plus `default`. */
  ownership?: Record<string, number>;
}

interface WorldActor extends Owned {
  id: string;
  name?: string | null;
  type?: string;
}

interface WorldScene extends Owned {
  name?: string | null;
  active?: boolean;
  navigation?: boolean;
  navName?: string;
  tokens?: Iterable<{ actorId?: string | null; hidden?: boolean }>;
}

/** The parts of `game` the glossary reads. */
export interface GlossaryWorld {
  users?: Iterable<{ id: string; isGM: boolean; character?: { id: string } | null }>;
  actors?: Iterable<WorldActor>;
  scenes?: Iterable<WorldScene>;
}

/** Every name in the world that all players can see, active-scene names first. */
export function collectGlossary(world: GlossaryWorld): GlossaryEntry[] {
  const players = [...(world.users ?? [])].filter((u) => !u.isGM);
  // Every player, because any of them may read the page. An explicit level,
  // None included, overrides the default. Without players only the default is left.
  const visible = ({ ownership = {} }: Owned) => {
    const fallback = ownership.default ?? 0;
    const levels = players.length ? players.map((u) => ownership[u.id] ?? fallback) : [fallback];
    return levels.every((level) => level >= OWNERSHIP_LIMITED);
  };
  // Players' own characters are known to the table, whatever their ownership.
  const party = new Set(players.map((u) => u.character?.id).filter(Boolean));

  const scenes = [...(world.scenes ?? [])];
  const inPlay = new Set<string>();
  for (const scene of scenes.filter((s) => s.active)) {
    for (const token of scene.tokens ?? []) {
      if (!token.hidden && token.actorId) inPlay.add(token.actorId);
    }
  }

  const found: GlossaryEntry[] = [];
  const add = (name: string | null | undefined, kind: GlossaryEntry['kind'], active: boolean) => {
    // Control characters (which the server refuses) and runs of spaces.
    const term = (name ?? '').replace(/[\p{Cc}\s]+/gu, ' ').trim();
    if (term && [...term].length <= MAX_TERM_CHARS) found.push({ term, kind, active });
  };
  // Tokens give no names of their own: whether players have seen one depends
  // on walls, light and fog, which the GM's client does not know.
  for (const actor of world.actors ?? []) {
    if (!visible(actor) && !party.has(actor.id)) continue;
    const kind = actor.type === 'character' ? 'character' : 'npc';
    add(actor.name, kind, inPlay.has(actor.id));
  }
  for (const scene of scenes) {
    if (scene.active || (scene.navigation && visible(scene))) {
      add(scene.navName || scene.name, 'place', scene.active === true);
    }
  }

  // Active first, so they win over a namesake and survive the cut.
  found.sort((a, b) => Number(b.active) - Number(a.active));
  const entries = new Map<string, GlossaryEntry>();
  for (const entry of found) if (!entries.has(entry.term)) entries.set(entry.term, entry);
  return [...entries.values()].slice(0, MAX_ENTRIES);
}

/** Sends the glossary when the SFU connects and when the names change. */
export class GlossaryPublisher {
  readonly #transport: MediaSoupVTTClient;
  readonly #cleanup: Array<() => void> = [];
  #timer: ReturnType<typeof setTimeout> | undefined;
  /** The last list sent on this connection, as JSON. */
  #sent: string | undefined;

  constructor(transport: MediaSoupVTTClient) {
    this.#transport = transport;
    this.#cleanup.push(
      transport.on('stateChanged', ({ state }) => {
        this.#sent = undefined;
        if (state === 'connected') this.#schedule();
      }),
    );
    for (const hook of HOOKS) {
      const id = Hooks.on(hook, () => this.#schedule());
      this.#cleanup.push(() => Hooks.off(hook, id));
    }
  }

  close(): void {
    clearTimeout(this.#timer);
    for (const undo of this.#cleanup.splice(0)) undo();
  }

  #schedule(): void {
    if (!game.user?.isGM || !this.#transport.isConnected) return;
    this.#timer ??= setTimeout(() => this.#publish(), GLOSSARY_DELAY_MS);
  }

  #publish(): void {
    this.#timer = undefined;
    // Before `ready` the world's collections are not there yet; that hook
    // schedules another pass.
    if (!this.#transport.isConnected || !(game as GlossaryWorld).actors) return;
    const entries = collectGlossary(game as GlossaryWorld);
    const json = JSON.stringify(entries);
    if (json === this.#sent) return;
    this.#sent = json;
    this.#transport.sendGlossary(entries);
    log(`Sent ${entries.length} world names for transcription.`, 'debug');
  }
}
