import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import { HttpError } from './http.ts';
import type { LinkRecord, Store } from './store.ts';

export type Principal = { scope: 'admin' } | { scope: 'publish'; app: string; tokenId: string };

export function sha256(value: string): Buffer {
  return createHash('sha256').update(value).digest();
}

export function newToken(): string {
  return `apps_${randomBytes(32).toString('base64url')}`;
}

export function newTokenId(): string {
  return randomBytes(8).toString('hex');
}

/**
 * Works out who is calling. Tokens are compared as sha256 digests with
 * timingSafeEqual, so neither the comparison nor the token's length leaks timing.
 */
export async function authenticate(req: IncomingMessage, adminToken: string, store: Store): Promise<Principal> {
  const header = req.headers.authorization ?? '';
  const match = /^Bearer\s+(\S+)\s*$/i.exec(header);
  if (!match) throw new HttpError(401, 'unauthorized', 'Send Authorization: Bearer <token>');
  const presented = sha256(match[1]!);

  if (timingSafeEqual(presented, sha256(adminToken))) return { scope: 'admin' };

  let found: Principal | null = null;
  for (const token of await store.listTokens()) {
    const stored = Buffer.from(token.hash, 'hex');
    if (stored.length === presented.length && timingSafeEqual(stored, presented)) {
      found = { scope: 'publish', app: token.app, tokenId: token.id };
    }
  }
  if (!found) throw new HttpError(401, 'unauthorized', 'Token is not valid for this remote');
  return found;
}

export function requireAdmin(principal: Principal): void {
  if (principal.scope !== 'admin') throw new HttpError(403, 'forbidden', 'This needs the admin token');
}

/** Admin, or a publish token for this app. */
export function requireApp(principal: Principal, app: string): void {
  if (principal.scope === 'publish' && principal.app !== app) {
    throw new HttpError(403, 'forbidden', `This token can only publish ${principal.app}`);
  }
}

export function newLinkKey(): string {
  return `key_${randomBytes(32).toString('base64url')}`;
}

/**
 * How a request may read a private app: with a link key in ?key=, which pages
 * and feeds then pass on in every URL they give out, or with a bearer token
 * (the admin token, a publish token for the app, or a link key), which the
 * client sends again on its own.
 */
export type PrivateAccess = { via: 'key'; key: string } | { via: 'header' };

/** Finds the app's link with this key. A link that expired still matches. */
async function findLink(store: Store, app: string, key: string) {
  const presented = sha256(key);
  let found: LinkRecord | null = null;
  for (const link of await store.listLinks()) {
    const stored = Buffer.from(link.hash, 'hex');
    if (stored.length === presented.length && timingSafeEqual(stored, presented) && link.app === app) found = link;
  }
  return found;
}

export function linkExpired(link: LinkRecord, now = Date.now()): boolean {
  return link.expiresAt !== null && Date.parse(link.expiresAt) <= now;
}

/**
 * Who may read a private app's public routes. Null means nobody, which the
 * routes answer with the same 404 as an app that doesn't exist. A key that
 * belonged to a link that expired gets 403, so its holder knows to ask again.
 */
export async function privateAccess(req: IncomingMessage, query: URLSearchParams, app: string, adminToken: string, store: Store): Promise<PrivateAccess | null> {
  const key = query.get('key');
  if (key) {
    const link = await findLink(store, app, key);
    if (link && linkExpired(link)) {
      throw new HttpError(403, 'link_expired', `This link expired on ${link.expiresAt!.slice(0, 10)}. Ask for a new one.`);
    }
    if (link) return { via: 'key', key };
  }
  const match = /^Bearer\s+(\S+)\s*$/i.exec(req.headers.authorization ?? '');
  if (!match) return null;
  const token = match[1]!;
  const presented = sha256(token);
  if (timingSafeEqual(presented, sha256(adminToken))) return { via: 'header' };
  for (const record of await store.listTokens()) {
    const stored = Buffer.from(record.hash, 'hex');
    if (stored.length === presented.length && timingSafeEqual(stored, presented) && record.app === app) return { via: 'header' };
  }
  const link = await findLink(store, app, token);
  return link && !linkExpired(link) ? { via: 'header' } : null;
}
