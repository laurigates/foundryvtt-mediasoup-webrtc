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

/** CONST.TOKEN_DISPLAY_MODES.HOVER and ALWAYS: everyone can see the nameplate. */
const PUBLIC_NAMEPLATES: readonly number[] = [30, 50];

/** The server's limits (`GLOSSARY_MAX_*` in `server/src/tap.rs`). */
const MAX_ENTRIES = 500;
const MAX_TERM_CHARS = 80;

/** Changes come in bursts (a scene import, a fight), so wait for a pause. */
export const GLOSSARY_DEBOUNCE_MS = 2000;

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
] as const;

interface NamedDocument {
  name?: string | null;
}

interface WorldActor extends NamedDocument {
  type?: string;
  ownership?: Record<string, number>;
}

interface WorldToken extends NamedDocument {
  hidden?: boolean;
  displayName?: number;
  actor?: WorldActor | null;
}

interface WorldScene extends NamedDocument {
  active?: boolean;
  navigation?: boolean;
  navName?: string;
  tokens?: Iterable<WorldToken>;
}

/** The parts of `game` the glossary reads. */
export interface GlossaryWorld {
  users?: Iterable<{ id: string; isGM: boolean }>;
  actors?: Iterable<WorldActor>;
  scenes?: Iterable<WorldScene>;
}

/** Every name in the world that players can see, active-scene names first. */
export function collectGlossary(world: GlossaryWorld): GlossaryEntry[] {
  const playerIds = [...(world.users ?? [])].filter((u) => !u.isGM).map((u) => u.id);
  const seenByPlayers = ({ ownership = {} }: WorldActor) =>
    ['default', ...playerIds].some((id) => (ownership[id] ?? 0) >= OWNERSHIP_LIMITED);
  const kindOf = (actor?: WorldActor | null) => (actor?.type === 'character' ? 'character' : 'npc');

  const entries = new Map<string, GlossaryEntry>();
  const add = (name: string | null | undefined, kind: GlossaryEntry['kind'], active: boolean) => {
    // Control characters (which the server refuses) and runs of spaces.
    const term = (name ?? '').replace(/[\p{Cc}\s]+/gu, ' ').trim();
    if (!term || [...term].length > MAX_TERM_CHARS || entries.has(term)) return;
    entries.set(term, { term, kind, active });
  };

  // Active names first: the first entry for a name wins, and so does the
  // front of the list when it is cut.
  const scenes = [...(world.scenes ?? [])];
  const listed = scenes.filter((s) => s.navigation === true);
  for (const scene of scenes.filter((s) => s.active)) {
    for (const token of scene.tokens ?? []) {
      if (token.hidden || !PUBLIC_NAMEPLATES.includes(token.displayName ?? 0)) continue;
      add(token.name, kindOf(token.actor), true);
    }
  }
  for (const scene of listed.filter((s) => s.active))
    add(scene.navName || scene.name, 'place', true);
  for (const actor of world.actors ?? []) {
    if (seenByPlayers(actor)) add(actor.name, kindOf(actor), false);
  }
  for (const scene of listed) add(scene.navName || scene.name, 'place', false);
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
    clearTimeout(this.#timer);
    this.#timer = setTimeout(() => this.#publish(), GLOSSARY_DEBOUNCE_MS);
  }

  #publish(): void {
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
