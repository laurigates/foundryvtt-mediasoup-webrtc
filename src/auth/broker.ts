/**
 * Hands each user a signed per-user SFU token (ADR-006).
 *
 * The signing key lives only in the browsers of GMs who entered it (a client
 * setting, so localStorage). A player asks over the module's socket channel;
 * Foundry's server relays the request together with the requester's user id
 * from its session, so the GM signs that id, never one the requester claims.
 * The answer goes to the requester alone (`recipients`), and the player keeps
 * it until shortly before it expires.
 */

import { MODULE_ID } from '../constants/index.js';
import { mintToken, tokenExpiry } from './token.js';

/** The module's socket channel (`module.<id>`). */
export const SOCKET_CHANNEL = `module.${MODULE_ID}`;

/** Lifetime of a minted token. */
export const TOKEN_TTL_S = 7 * 24 * 60 * 60;

/** Ask for a new token once the cached one has less than this left. */
export const TOKEN_REFRESH_MARGIN_S = 24 * 60 * 60;

/** A cached token is still offered if it is valid for at least this long. */
const MIN_REMAINING_S = 60;

/** How long a player waits for a GM to answer. */
const DEFAULT_TIMEOUT_MS = 5000;

/**
 * `game.socket` as used here. Foundry's server passes the sender's user id as
 * the handler's second argument and honours `recipients` on emit.
 */
export interface ModuleSocket {
  emit(event: string, data: unknown, options?: { recipients?: string[] }): void;
  on(event: string, handler: (data: unknown, senderId: string) => void): void;
  off?(event: string, handler: (data: unknown, senderId: string) => void): void;
}

export interface TokenBrokerDeps {
  socket: ModuleSocket;
  worldId: () => string;
  selfId: () => string;
  /** Whether a user id belongs to a GM (`game.users.get(id)?.isGM`). */
  isGM: (userId: string) => boolean;
  /** The signing key held by this browser, or '' (players, or a GM without it). */
  signingKey: () => string;
  storage: Pick<Storage, 'getItem' | 'setItem'> | undefined;
  /** Milliseconds since the epoch. */
  now: () => number;
  timeoutMs?: number;
}

interface TokenRequest {
  type: 'tokenRequest';
  requestId: string;
}

interface TokenGrant {
  type: 'tokenGrant';
  requestId: string;
  token: string;
}

function isRequest(data: unknown): data is TokenRequest {
  const d = data as Partial<TokenRequest> | null;
  return d?.type === 'tokenRequest' && typeof d.requestId === 'string';
}

function isGrant(data: unknown): data is TokenGrant {
  const d = data as Partial<TokenGrant> | null;
  return d?.type === 'tokenGrant' && typeof d.requestId === 'string' && typeof d.token === 'string';
}

function newRequestId(): string {
  return globalThis.crypto?.randomUUID?.() ?? Math.random().toString(36).slice(2);
}

export class TokenBroker {
  readonly #deps: TokenBrokerDeps;
  readonly #pending = new Map<string, (token: string) => void>();

  constructor(deps: TokenBrokerDeps) {
    this.#deps = deps;
  }

  /** Install the socket handler. Returns a function that removes it. */
  listen(): () => void {
    const handler = (data: unknown, senderId: string) => this.#onMessage(data, senderId);
    this.#deps.socket.on(SOCKET_CHANNEL, handler);
    return () => this.#deps.socket.off?.(SOCKET_CHANNEL, handler);
  }

  /**
   * A token for this user and world, or undefined when none can be had (no
   * key here, no cached token, and no GM with the key answered).
   */
  async getToken(): Promise<string | undefined> {
    const key = this.#deps.signingKey();
    if (key) return this.#mint(key, this.#deps.selfId());

    const nowS = this.#deps.now() / 1000;
    const cached = this.#readCache();
    const cachedExp = cached ? tokenExpiry(cached) : undefined;
    if (cached && cachedExp !== undefined && cachedExp > nowS + TOKEN_REFRESH_MARGIN_S) {
      return cached;
    }

    const fresh = await this.#request();
    if (fresh) {
      this.#writeCache(fresh);
      return fresh;
    }
    if (cached && cachedExp !== undefined && cachedExp > nowS + MIN_REMAINING_S) return cached;
    return undefined;
  }

  #mint(key: string, userId: string): Promise<string> {
    const exp = Math.floor(this.#deps.now() / 1000) + TOKEN_TTL_S;
    return mintToken(key, { sub: userId, room: this.#deps.worldId(), exp });
  }

  #request(): Promise<string | undefined> {
    const requestId = newRequestId();
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.#pending.delete(requestId);
        resolve(undefined);
      }, this.#deps.timeoutMs ?? DEFAULT_TIMEOUT_MS);
      this.#pending.set(requestId, (token) => {
        clearTimeout(timer);
        this.#pending.delete(requestId);
        resolve(token);
      });
      const request: TokenRequest = { type: 'tokenRequest', requestId };
      this.#deps.socket.emit(SOCKET_CHANNEL, request);
    });
  }

  #onMessage(data: unknown, senderId: string): void {
    if (isRequest(data)) {
      void this.#answer(data, senderId);
    } else if (isGrant(data) && this.#deps.isGM(senderId)) {
      this.#pending.get(data.requestId)?.(data.token);
    }
  }

  async #answer(request: TokenRequest, senderId: string): Promise<void> {
    const key = this.#deps.signingKey();
    if (!key || !senderId) return;
    const grant: TokenGrant = {
      type: 'tokenGrant',
      requestId: request.requestId,
      token: await this.#mint(key, senderId),
    };
    this.#deps.socket.emit(SOCKET_CHANNEL, grant, { recipients: [senderId] });
  }

  get #cacheKey(): string {
    return `${MODULE_ID}.token.${this.#deps.worldId()}.${this.#deps.selfId()}`;
  }

  #readCache(): string | null {
    try {
      return this.#deps.storage?.getItem(this.#cacheKey) ?? null;
    } catch {
      return null;
    }
  }

  #writeCache(token: string): void {
    try {
      this.#deps.storage?.setItem(this.#cacheKey, token);
    } catch {
      // Private window or blocked storage: the token is just not kept.
    }
  }
}
