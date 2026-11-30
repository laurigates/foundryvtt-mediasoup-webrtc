/**
 * The module's TokenBroker, bound to the Foundry globals (ADR-006).
 */

import { MODULE_ID, SETTING_MEDIASOUP_SIGNING_KEY } from '../constants/index.js';
import { type ModuleSocket, TokenBroker } from './broker.js';

let broker: TokenBroker | undefined;

function browserStorage(): Storage | undefined {
  try {
    return globalThis.localStorage;
  } catch {
    return undefined;
  }
}

/**
 * The broker, created and listening on first use. Undefined until
 * `game.socket` exists. Called from `ready` (so a GM answers requests even
 * before its own A/V connects) and before each SFU connect.
 */
export function tokenBroker(): TokenBroker | undefined {
  if (broker) return broker;
  const socket = (game as { socket?: ModuleSocket }).socket;
  if (!socket) return undefined;
  broker = new TokenBroker({
    socket,
    worldId: () => game.world?.id ?? '',
    selfId: () => game.user?.id ?? game.userId ?? '',
    isGM: (userId) => game.users?.get(userId)?.isGM === true,
    signingKey: () => String(game.settings.get(MODULE_ID, SETTING_MEDIASOUP_SIGNING_KEY) ?? ''),
    storage: browserStorage(),
    now: () => Date.now(),
  });
  broker.listen();
  return broker;
}

/** Forget the broker (tests install a fresh `game` per test). */
export function resetTokenBroker(): void {
  broker = undefined;
}
