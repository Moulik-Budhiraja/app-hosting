import { promises as fs } from 'node:fs';
import { createServer } from 'node:http';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import path from 'node:path';
import { authenticate, linkExpired, newLinkKey, newToken, newTokenId, privateAccess, requireAdmin, requireApp, sha256 } from './auth.ts';
import type { Principal } from './auth.ts';
import type { Config } from './config.ts';
import { FEEDS, MANIFEST, PLATFORM_NAMES, detectPlatform, feedName, downloadFile, installManifest, installUrl, electronLatest, liveReleases, platformReleases, releasePath, sparkleAppcast, withQuery } from './feeds.ts';
import { serveReleaseFile } from './files.ts';
import { iconVersion, removeIcon, setIcon } from './icons.ts';
import { HttpError, badRequest, isObject, notFound, readJson, redirect, send, sendError, sendHtml, sendJson, sendNoContent, splitPath } from './http.ts';
import { DOWNLOAD_SCRIPT, IPAD_SCRIPT, appPage, downloadPage, indexPage } from './pages.ts';
import { isSparklePublicKey } from './sparkle.ts';
import { Store, isAppName } from './store.ts';
import type { AppRecord, LinkRecord, Platform, Release } from './store.ts';
import { PLATFORMS, isPlatform } from './store.ts';
import { UPLOAD_TTL_MS, cleanupUploads, commitUpload, receiveFile, startUpload } from './uploads.ts';
import { channelOf, compareVersions, isChannel, isVersion } from './versions.ts';
import type { Channel } from './versions.ts';

export interface AppServer {
  server: Server;
  store: Store;
  stop(): Promise<void>;
}

export async function createAppServer(config: Config): Promise<AppServer> {
  const store = new Store(config.dataDir);
  await store.init();
  await cleanupUploads(store);
  const cleanup = setInterval(() => {
    cleanupUploads(store).catch((error) => console.error('upload cleanup failed', error));
  }, Math.min(UPLOAD_TTL_MS, 10 * 60 * 1000));
  cleanup.unref();

  const server = createServer((req, res) => {
    handle(config, store, req, res).catch((error: unknown) => {
      if (res.headersSent) {
        res.destroy();
        return;
      }
      if (error instanceof HttpError) {
        // An error before the whole body was read leaves the rest unread, so close the connection.
        sendError(res, error, req.complete ? {} : { connection: 'close' });
      } else {
        console.error(`${req.method} ${req.url} failed`, error);
        sendError(res, new HttpError(500, 'internal', 'Something went wrong'), { connection: 'close' });
      }
    });
  });
  server.requestTimeout = 2 * 60 * 60 * 1000; // large uploads over slow links
  server.headersTimeout = 60 * 1000;

  return {
    server,
    store,
    stop: () =>
      new Promise<void>((resolve) => {
        clearInterval(cleanup);
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  };
}

async function handle(config: Config, store: Store, req: IncomingMessage, res: ServerResponse): Promise<void> {
  const url = new URL(req.url ?? '/', 'http://localhost');
  let pathname = url.pathname;
  const host = (req.headers.host ?? '').toLowerCase().replace(/:\d+$/, '');
  const alias = config.hostAliases.get(host);
  if (alias && !pathname.startsWith('/api/') && pathname !== '/healthz') pathname = `/${alias}${pathname}`;
  const segments = splitPath(pathname);

  if (segments[0] === 'api') return api(config, store, req, res, segments.slice(1));

  // Everything outside /api is public and read-only, so any website may read it
  // with GET or HEAD. Other methods get 405 and no CORS headers.
  const method = req.method ?? 'GET';
  if (method === 'OPTIONS') return preflight(req, res);
  if (method !== 'GET' && method !== 'HEAD') {
    throw new HttpError(405, 'method_not_allowed', `${method} isn't allowed here`);
  }
  res.setHeader('access-control-allow-origin', '*');
  res.setHeader('access-control-expose-headers', CORS_EXPOSED);
  if (segments.length === 1 && segments[0] === 'healthz') {
    return sendJson(res, 200, { ok: true, remote: config.remoteName });
  }
  if (segments.length === 1 && segments[0] === '') {
    const apps = (await store.listApps()).filter((app) => !app.private);
    const rows = await Promise.all(apps.map(async (app) => ({ app, latest: liveReleases(await store.listReleases(app.name))[0] })));
    return sendHtml(res, 200, indexPage(config.remoteName, rows));
  }
  return publicApp(config, store, req, res, segments, url.searchParams);
}

const CORS_EXPOSED = 'Link, ETag, Content-Range, Accept-Ranges';

/** Answers a CORS preflight for the public routes. */
function preflight(req: IncomingMessage, res: ServerResponse): void {
  const requested = req.headers['access-control-request-headers'];
  res.writeHead(204, {
    'access-control-allow-origin': '*',
    'access-control-allow-methods': 'GET, HEAD, OPTIONS',
    // Echo the request headers the page asks for, such as Range or If-None-Match. Nothing here reads credentials.
    ...(requested && /^[A-Za-z0-9!#$%&'*+.^_`|~, -]+$/.test(requested) ? { 'access-control-allow-headers': requested } : {}),
    'access-control-max-age': '86400',
    'cache-control': 'no-store',
    vary: 'Access-Control-Request-Headers',
  });
  res.end();
}

/** Default and largest page size of releases.json. */
export const RELEASES_PAGE = { default: 20, max: 100 };

/** Each platform's feed URL, for the platforms that have a feed. */
function feedUrls(app: AppRecord, url: (path: string) => string, platforms: readonly Platform[] = PLATFORMS, channel: Channel = 'stable') {
  return Object.fromEntries(platforms.flatMap((platform) => {
    const name = feedName(app.updater, platform, channel);
    return name ? [[platform, url(name)]] : [];
  }));
}

/** A release as the public JSON routes show it: a releases.json entry. `query` is a private app's key=…, added to each URL. */
function publicRelease(config: Config, app: AppRecord, release: Release, query = '') {
  const base = `${config.publicUrl}/${app.name}/`;
  return {
    version: release.version,
    channel: channelOf(release.version),
    build: release.build,
    publishedAt: release.publishedAt,
    // The macOS minimum, for readers from before Windows support.
    minimumSystemVersion: release.platforms.mac?.minimumSystemVersion ?? null,
    notes: release.notes,
    platforms: release.platforms,
    // Opening this on an iPhone or iPad installs the release.
    ...(release.platforms.ios ? { installUrl: installUrl(app, release, config.publicUrl, query) } : {}),
    files: release.files.map((file) => ({ name: file.name, platform: file.platform, role: file.role, size: file.size, url: withQuery(base + releasePath(release, file), query) })),
  };
}

/** The app's public metadata: what its page and feeds already show. */
function publicAppInfo(config: Config, app: AppRecord, releases: Release[], query = '') {
  const base = `${config.publicUrl}/${app.name}/`;
  const url = (path: string) => withQuery(base + path, query);
  const platforms = PLATFORMS.filter((platform) => platformReleases(releases, platform).length > 0);
  return {
    name: app.name,
    title: app.title,
    updater: app.updater,
    platforms,
    icon: app.icon ? url(`icon.png?v=${iconVersion(app)}`) : null,
    urls: {
      page: url(''),
      download: url('download'),
      downloads: Object.fromEntries(platforms.map((platform) => [platform, url(`download/${platform}`)])),
      feeds: feedUrls(app, url, platforms),
      latest: url('latest.json'),
      releases: url('releases.json'),
    },
  };
}

/** The channel a public route was asked for with ?channel=, stable when it wasn't. */
function requestedChannel(query: URLSearchParams): Channel {
  const raw = query.get('channel');
  if (raw === null) return 'stable';
  if (!isChannel(raw)) throw badRequest('invalid_channel', 'channel must be stable or beta');
  return raw;
}

function pageSize(query: URLSearchParams): number {
  const raw = query.get('limit');
  if (raw === null) return RELEASES_PAGE.default;
  const limit = /^\d{1,4}$/.test(raw) ? Number(raw) : NaN;
  if (!(limit >= 1 && limit <= RELEASES_PAGE.max)) throw badRequest('invalid_limit', `limit must be 1 to ${RELEASES_PAGE.max}`);
  return limit;
}

async function publicApp(config: Config, store: Store, req: IncomingMessage, res: ServerResponse, segments: string[], query: URLSearchParams): Promise<void> {
  const [name, ...rest] = segments;
  const app = await store.getApp(name ?? '');
  if (!app) throw notFound();
  // A private app answers like a missing one unless the request has a link key or a token.
  let key = '';
  if (app.private) {
    const access = await privateAccess(req, query, app.name, config.adminToken, store);
    if (!access) throw notFound();
    if (access.via === 'key') key = `key=${encodeURIComponent(access.key)}`;
    res.setHeader('x-robots-tag', 'noindex, nofollow');
  }
  const isPrivate = Boolean(app.private);
  const releases = await store.listReleases(app.name);
  const route = rest.join('/');

  if (rest.length === 0) return redirect(res, 301, withQuery(`/${app.name}/`, key), isPrivate);
  if (route === '') {
    const requested = query.get('platform');
    const html = appPage(config.remoteName, app, releases, {
      requested: isPlatform(requested) ? requested : null,
      visitor: detectPlatform(req.headers['user-agent']),
      channel: requestedChannel(query),
    }, key, config.publicUrl);
    return sendHtml(res, 200, html, { vary: 'User-Agent' }, IPAD_SCRIPT);
  }

  if (route === 'icon.png') {
    if (!app.icon) throw notFound(`${app.title} has no icon`);
    const etag = `"${app.icon.sha256.slice(0, 32)}"`;
    const headers = {
      'content-type': 'image/png',
      // Pages link to icon.png?v=<hash>, so a matching ?v can be cached for good.
      'cache-control': query.get('v') === iconVersion(app) ? `${isPrivate ? 'private' : 'public'}, max-age=31536000, immutable` : 'no-cache',
      etag,
    };
    if (req.headers['if-none-match'] === etag) {
      res.writeHead(304, headers);
      res.end();
      return;
    }
    const data = await fs.readFile(store.iconFile(app.name));
    if (req.method === 'HEAD') {
      res.writeHead(200, { ...headers, 'content-length': data.length, 'x-content-type-options': 'nosniff' });
      res.end();
      return;
    }
    return send(res, 200, data, headers);
  }

  if (rest[0] === 'download' && rest.length === 2) {
    const platform = rest[1];
    if (!isPlatform(platform)) throw notFound();
    const latest = platformReleases(releases, platform, requestedChannel(query))[0];
    if (!latest) throw notFound(`${app.title} has no ${PLATFORM_NAMES[platform]} release yet`);
    return redirect(res, 302, withQuery(`../${releasePath(latest, downloadFile(latest, platform)!)}`, key));
  }

  if (route === 'download') {
    const channel = requestedChannel(query);
    const available = PLATFORMS.filter((platform) => platformReleases(releases, platform, channel).length > 0);
    if (!available.length) throw notFound(`${app.title} has no releases yet`);
    const visitor = detectPlatform(req.headers['user-agent']);
    const headers = { vary: 'User-Agent', 'cache-control': 'no-cache' };
    // A visitor on a platform the app doesn't ship for sees the page, which says what it does ship for.
    const beta = channel === 'beta' ? 'channel=beta' : '';
    if (visitor && !available.includes(visitor)) return send(res, 302, '', { location: withQuery(withQuery('./', beta), key), ...headers });
    const platform = visitor ?? available[0]!;
    // An iPhone can't install a downloaded .ipa. The page has the button that installs it.
    const ios = withQuery(withQuery('./?platform=ios', beta), key);
    if (platform === 'ios') return send(res, 302, '', { location: ios, ...headers });
    const latest = platformReleases(releases, platform, channel)[0]!;
    const file = withQuery(releasePath(latest, downloadFile(latest, platform)!), key);
    // A browser on an iPad says it's a Mac, and only a page can tell them apart.
    if (/Macintosh/.test(req.headers['user-agent'] ?? '') && available.includes('ios') && platform === 'mac') {
      return sendHtml(res, 200, downloadPage(app, file, ios, key), headers, DOWNLOAD_SCRIPT);
    }
    return send(res, 302, '', { location: file, ...headers });
  }

  const feed = Object.hasOwn(FEEDS[app.updater], route) ? FEEDS[app.updater][route] : undefined;
  if (feed) {
    if (app.updater === 'sparkle') {
      return send(res, 200, sparkleAppcast(app, releases, config.publicUrl, feed.platform, feed.channel, key), {
        'content-type': 'application/rss+xml; charset=utf-8',
        'cache-control': 'no-cache',
      });
    }
    const yml = electronLatest(releases, feed.platform, feed.channel, key);
    if (!yml) throw notFound(`${app.title} has no ${PLATFORM_NAMES[feed.platform]} releases yet`);
    return send(res, 200, yml, { 'content-type': 'text/yaml; charset=utf-8', 'cache-control': 'no-cache' });
  }

  const noCache = { 'cache-control': 'no-cache' };

  if (route === 'app.json') return sendJson(res, 200, publicAppInfo(config, app, releases, key), noCache);

  if (route === 'latest.json') {
    const channel = requestedChannel(query);
    const requested = query.get('platform');
    if (requested !== null) {
      if (!isPlatform(requested)) throw badRequest('invalid_platform', 'platform must be mac, windows or ios');
      const latest = platformReleases(releases, requested, channel)[0];
      if (!latest) throw notFound(`${app.title} has no ${PLATFORM_NAMES[requested]} release yet`);
      return sendJson(res, 200, publicRelease(config, app, latest, key), noCache);
    }
    return sendJson(res, 200, Object.fromEntries(PLATFORMS.map((platform) => {
      const latest = platformReleases(releases, platform, channel)[0];
      return [platform, latest ? publicRelease(config, app, latest, key) : null];
    })), noCache);
  }

  if (route === 'releases.json') {
    const limit = pageSize(query);
    const channel = requestedChannel(query);
    const before = query.get('before');
    if (before !== null && !isVersion(before)) throw badRequest('invalid_before', 'before must be a version like 1.2.3');
    const live = liveReleases(releases, channel).filter((release) => before === null || compareVersions(release.version, before) < 0);
    const page = live.slice(0, limit);
    const next = live.length > limit
      ? withQuery(`${config.publicUrl}/${app.name}/releases.json?limit=${limit}&before=${page.at(-1)!.version}${channel === 'beta' ? '&channel=beta' : ''}`, key)
      : null;
    return sendJson(res, 200, { releases: page.map((release) => publicRelease(config, app, release, key)), next }, {
      ...noCache,
      ...(next ? { link: `<${next}>; rel="next"` } : {}),
    });
  }

  if (rest.length === 2 && rest[0] === 'releases' && rest[1]!.endsWith('.json')) {
    const version = rest[1]!.slice(0, -'.json'.length);
    const release = liveReleases(releases, 'beta').find((candidate) => candidate.version === version);
    if (!release) throw notFound(`${app.title} has no live release ${version}`);
    return sendJson(res, 200, publicRelease(config, app, release, key), noCache);
  }

  if (rest.length === 3 && rest[0] === 'releases' && rest[2] === MANIFEST) {
    const release = liveReleases(releases, 'beta').find((candidate) => candidate.version === rest[1]);
    const icon = app.icon ? withQuery(`${config.publicUrl}/${app.name}/icon.png?v=${iconVersion(app)}`, key) : null;
    const manifest = release && installManifest(app, release, config.publicUrl, icon, key);
    if (!manifest) throw notFound();
    return send(res, 200, manifest, { 'content-type': 'text/xml; charset=utf-8', ...noCache });
  }

  if (rest.length === 3 && rest[0] === 'releases') {
    const release = releases.find((candidate) => candidate.version === rest[1]);
    const file = release?.files.find((candidate) => candidate.name === rest[2]);
    if (!release || !file) throw notFound();
    return serveReleaseFile(req, res, path.join(store.releaseDir(app.name, release.version), file.name), file, isPrivate);
  }

  throw notFound();
}

// API

function appView(config: Config, app: AppRecord) {
  const base = `${config.publicUrl}/${app.name}/`;
  return {
    ...app,
    private: Boolean(app.private),
    urls: {
      page: base,
      download: `${base}download`,
      // The macOS feed, for readers from before Windows support.
      feed: base + feedName(app.updater, 'mac'),
      feeds: feedUrls(app, (path) => base + path),
      updateBase: base,
      ...(app.icon ? { icon: `${base}icon.png?v=${iconVersion(app)}` } : {}),
    },
  };
}

function releaseView(config: Config, app: AppRecord, release: Release) {
  const base = `${config.publicUrl}/${app.name}/`;
  return { ...release, channel: channelOf(release.version), files: release.files.map((file) => ({ ...file, url: base + releasePath(release, file) })) };
}

async function requireExistingApp(store: Store, name: string | undefined): Promise<AppRecord> {
  const app = await store.getApp(name ?? '');
  if (!app) throw notFound(`No app named ${name} on this remote`);
  return app;
}

function expect(req: IncomingMessage, method: string): void {
  if (req.method !== method) throw new HttpError(405, 'method_not_allowed', `Use ${method} here`);
}

async function api(config: Config, store: Store, req: IncomingMessage, res: ServerResponse, segments: string[]): Promise<void> {
  const principal: Principal = await authenticate(req, config.adminToken, store);
  const [first, appName, second, third, fourth, fifth] = segments;
  const method = req.method ?? 'GET';

  if (first === 'whoami' && segments.length === 1) {
    expect(req, 'GET');
    return sendJson(res, 200, principal.scope === 'admin'
      ? { remote: config.remoteName, scope: 'admin' }
      : { remote: config.remoteName, scope: 'publish', app: principal.app });
  }
  if (first !== 'apps') throw notFound();

  // /api/apps
  if (segments.length === 1) {
    requireAdmin(principal);
    if (method === 'GET') {
      const apps = await store.listApps();
      return sendJson(res, 200, await Promise.all(apps.map(async (app) => {
        const latest = (await store.listReleases(app.name))[0];
        return { ...appView(config, app), latest: latest ? releaseView(config, app, latest) : null };
      })));
    }
    expect(req, 'POST');
    return sendJson(res, 201, appView(config, await createApp(store, await readJson(req))));
  }

  requireApp(principal, appName ?? '');

  // /api/apps/<app>
  if (segments.length === 2) {
    const app = await requireExistingApp(store, appName);
    if (method === 'GET') {
      const releases = await store.listReleases(app.name);
      return sendJson(res, 200, { ...appView(config, app), releases: releases.map((release) => releaseView(config, app, release)) });
    }
    expect(req, 'PATCH');
    requireAdmin(principal);
    return sendJson(res, 200, appView(config, await updateApp(store, app, await readJson(req))));
  }

  const app = await requireExistingApp(store, appName);

  // /api/apps/<app>/icon
  if (second === 'icon' && segments.length === 3) {
    if (method === 'DELETE') {
      requireAdmin(principal);
      return sendJson(res, 200, appView(config, await removeIcon(store, app)));
    }
    expect(req, 'PUT');
    return sendJson(res, 200, appView(config, await setIcon(store, app, req)));
  }

  // /api/apps/<app>/tokens[/<id>]
  if (second === 'tokens') {
    requireAdmin(principal);
    if (segments.length === 3 && method === 'GET') {
      const tokens = (await store.listTokens()).filter((token) => token.app === app.name);
      return sendJson(res, 200, tokens.map(({ id, label, createdAt }) => ({ id, label, createdAt })));
    }
    if (segments.length === 3) {
      expect(req, 'POST');
      return sendJson(res, 201, await createToken(store, app, await readJson(req)));
    }
    if (segments.length === 4) {
      expect(req, 'DELETE');
      await revokeToken(store, app, third ?? '');
      return sendNoContent(res);
    }
  }

  // /api/apps/<app>/links[/<id>]
  if (second === 'links') {
    requireAdmin(principal);
    if (segments.length === 3 && method === 'GET') {
      const links = (await store.listLinks()).filter((link) => link.app === app.name);
      return sendJson(res, 200, links.map((link) => linkView(link)));
    }
    if (segments.length === 3) {
      expect(req, 'POST');
      return sendJson(res, 201, await createLink(config, store, app, await readJson(req)));
    }
    if (segments.length === 4) {
      expect(req, 'DELETE');
      await revokeLink(store, app, third ?? '');
      return sendNoContent(res);
    }
  }

  // /api/apps/<app>/releases/<version>/(withdraw|restore)
  if (second === 'releases' && segments.length === 5 && (fourth === 'withdraw' || fourth === 'restore')) {
    expect(req, 'POST');
    requireAdmin(principal);
    const release = await store.withLock(app.name, async () => {
      const found = await store.getRelease(app.name, third ?? '');
      if (!found) throw notFound(`No release ${third} of ${app.name}`);
      const updated = { ...found, withdrawn: fourth === 'withdraw' };
      await store.saveRelease(app.name, updated);
      return updated;
    });
    return sendJson(res, 200, releaseView(config, app, release));
  }

  // /api/apps/<app>/uploads...
  if (second === 'uploads') {
    if (segments.length === 3) {
      expect(req, 'POST');
      const state = await startUpload(store, app, await readJson(req));
      return sendJson(res, 201, { uploadId: state.id, expiresAt: state.expiresAt, version: state.version, build: state.build });
    }
    if (segments.length === 6 && fourth === 'files') {
      expect(req, 'PUT');
      await receiveFile(store, app.name, third ?? '', fifth ?? '', req);
      return sendNoContent(res);
    }
    if (segments.length === 5 && fourth === 'commit') {
      expect(req, 'POST');
      const release = await commitUpload(store, app, third ?? '');
      return sendJson(res, 201, releaseView(config, app, release));
    }
  }

  throw notFound();
}

async function createApp(store: Store, body: unknown): Promise<AppRecord> {
  if (!isObject(body)) throw badRequest('invalid_body', 'Send a JSON object');
  const { name, updater, sparklePublicKey } = body;
  if (body.private !== undefined && typeof body.private !== 'boolean') throw badRequest('invalid_private', 'private must be true or false');
  if (!isAppName(name)) {
    throw badRequest('invalid_name', 'App names are 2-40 lowercase letters, digits and dashes, and not api, healthz, assets or download');
  }
  if (updater !== 'sparkle' && updater !== 'electron') throw badRequest('invalid_updater', 'updater must be sparkle or electron');
  const title = body.title ?? name;
  if (typeof title !== 'string' || !title.trim() || title.length > 100) throw badRequest('invalid_title', 'title must be 1-100 characters');
  if (updater === 'sparkle' && !isSparklePublicKey(sparklePublicKey)) {
    throw badRequest('invalid_public_key', 'Sparkle apps need sparklePublicKey: base64 of the 32-byte Ed25519 public key');
  }
  if (updater === 'electron' && sparklePublicKey !== undefined) {
    throw badRequest('invalid_public_key', 'sparklePublicKey is only for Sparkle apps');
  }
  const record: AppRecord = {
    name,
    title: title.trim(),
    updater,
    ...(updater === 'sparkle' ? { sparklePublicKey: sparklePublicKey as string } : {}),
    ...(body.private === true ? { private: true } : {}),
    createdAt: new Date().toISOString(),
  };
  await store.withLock(name, () => store.createApp(record));
  return record;
}

async function updateApp(store: Store, app: AppRecord, body: unknown): Promise<AppRecord> {
  if (!isObject(body)) throw badRequest('invalid_body', 'Send a JSON object');
  const { title, sparklePublicKey } = body;
  if (body.private !== undefined && typeof body.private !== 'boolean') throw badRequest('invalid_private', 'private must be true or false');
  if (title !== undefined && (typeof title !== 'string' || !title.trim() || title.length > 100)) {
    throw badRequest('invalid_title', 'title must be 1-100 characters');
  }
  if (sparklePublicKey !== undefined) {
    if (app.updater !== 'sparkle') throw badRequest('invalid_public_key', 'sparklePublicKey is only for Sparkle apps');
    if (!isSparklePublicKey(sparklePublicKey)) throw badRequest('invalid_public_key', 'sparklePublicKey must be base64 of 32 bytes');
  }
  return store.withLock(app.name, async () => {
    const current = (await store.getApp(app.name))!;
    const updated: AppRecord = {
      ...current,
      ...(typeof title === 'string' ? { title: title.trim() } : {}),
      ...(typeof sparklePublicKey === 'string' ? { sparklePublicKey } : {}),
    };
    if (body.private === true) updated.private = true;
    if (body.private === false) delete updated.private;
    await store.saveApp(updated);
    return updated;
  });
}

async function createToken(store: Store, app: AppRecord, body: unknown) {
  const label = isObject(body) && body.label !== undefined ? body.label : 'publish';
  if (typeof label !== 'string' || !label.trim() || label.length > 100) throw badRequest('invalid_label', 'label must be 1-100 characters');
  const token = newToken();
  const record = { id: newTokenId(), hash: sha256(token).toString('hex'), app: app.name, label: label.trim(), createdAt: new Date().toISOString() };
  await store.withLock('tokens', async () => store.saveTokens([...(await store.listTokens()), record]));
  return { id: record.id, label: record.label, createdAt: record.createdAt, token };
}

async function revokeToken(store: Store, app: AppRecord, id: string): Promise<void> {
  await store.withLock('tokens', async () => {
    const tokens = await store.listTokens();
    const remaining = tokens.filter((token) => !(token.app === app.name && token.id === id));
    if (remaining.length === tokens.length) throw notFound(`No token ${id} for ${app.name}`);
    await store.saveTokens(remaining);
  });
}

/** A link as the API lists it: never its key or hash. */
function linkView(link: LinkRecord) {
  return { id: link.id, label: link.label, createdAt: link.createdAt, expiresAt: link.expiresAt, expired: linkExpired(link) };
}

/** Longest a link may be given to last, when it expires at all. */
const MAX_LINK_DAYS = 3660;

async function createLink(config: Config, store: Store, app: AppRecord, body: unknown) {
  if (!isObject(body)) throw badRequest('invalid_body', 'Send a JSON object');
  const label = body.label ?? 'link';
  if (typeof label !== 'string' || !label.trim() || label.length > 100) throw badRequest('invalid_label', 'label must be 1-100 characters');
  const { expiresAt = null } = body;
  let expires: string | null = null;
  if (expiresAt !== null) {
    const time = typeof expiresAt === 'string' ? Date.parse(expiresAt) : NaN;
    if (!Number.isFinite(time) || time <= Date.now() || time > Date.now() + MAX_LINK_DAYS * 86_400_000) {
      throw badRequest('invalid_expires_at', `expiresAt must be a time in the next ${MAX_LINK_DAYS} days, or null for a link that never expires`);
    }
    expires = new Date(time).toISOString();
  }
  const key = newLinkKey();
  const record: LinkRecord = { id: newTokenId(), hash: sha256(key).toString('hex'), app: app.name, label: label.trim(), createdAt: new Date().toISOString(), expiresAt: expires };
  await store.withLock('links', async () => store.saveLinks([...(await store.listLinks()), record]));
  const base = `${config.publicUrl}/${app.name}/`;
  const url = (path: string) => withQuery(base + path, `key=${key}`);
  return {
    ...linkView(record),
    key,
    urls: {
      page: url(''),
      download: url('download'),
      downloads: Object.fromEntries(PLATFORMS.map((platform) => [platform, url(`download/${platform}`)])),
      feeds: feedUrls(app, url),
      betaFeeds: feedUrls(app, url, PLATFORMS, 'beta'),
    },
  };
}

async function revokeLink(store: Store, app: AppRecord, id: string): Promise<void> {
  await store.withLock('links', async () => {
    const links = await store.listLinks();
    const remaining = links.filter((link) => !(link.app === app.name && link.id === id));
    if (remaining.length === links.length) throw notFound(`No link ${id} for ${app.name}`);
    await store.saveLinks(remaining);
  });
}
