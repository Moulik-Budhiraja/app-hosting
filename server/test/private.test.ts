import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { after, before, describe, test } from 'node:test';
import { Store } from '../src/store.ts';
import { ADMIN, PUBLIC_URL, api, publish, raw, sparkleKeys, startServer } from './helpers.ts';
import type { Harness } from './helpers.ts';

const json = async (res: Response) => (await res.json()) as any;
const run = promisify(execFile);
const scripts = fileURLToPath(new URL('../../scripts/common/', import.meta.url));

/** The path and query of an absolute URL the server gave out, to ask the test server for it. */
const local = (h: Harness, url: string) => `${h.base}${url.slice(PUBLIC_URL.length)}`;

describe('private apps', () => {
  let h: Harness;
  const keys = sparkleKeys();
  const dmg = randomBytes(40);
  const exe = randomBytes(50);
  let publishToken: string;
  let link: any;

  before(async () => {
    h = await startServer('secret.example.test=hidden');
    for (const [name, priv] of [['hidden', true], ['open', false]] as const) {
      const res = await api(h, 'POST', '/api/apps', { name, title: name === 'hidden' ? 'Hidden' : 'Open', updater: 'sparkle', sparklePublicKey: keys.publicKey, private: priv });
      assert.equal(res.status, 201);
      assert.equal((await json(res)).private, priv);
    }
    for (const app of ['hidden', 'open']) {
      assert.equal((await publish(h, app, { version: '1.0.0', notes: 'First', edSignature: keys.sign(dmg) }, [{ name: 'App-1.0.0.dmg', role: 'dmg', data: dmg }])).status, 201);
      assert.equal((await publish(h, app, { version: '1.1.0', edSignature: keys.sign(dmg) }, [{ name: 'App-1.1.0.dmg', role: 'dmg', data: dmg }])).status, 201);
    }
    assert.equal((await publish(h, 'hidden', { version: '1.1.0', platform: 'windows', edSignature: keys.sign(exe) }, [{ name: 'App-Setup-1.1.0.exe', role: 'installer', data: exe }])).status, 201);
    publishToken = (await json(await api(h, 'POST', '/api/apps/hidden/tokens', { label: 'ci' }))).token;
    const made = await api(h, 'POST', '/api/apps/hidden/links', { label: 'Alice' });
    assert.equal(made.status, 201);
    link = await json(made);
  });
  after(async () => {
    await h.close();
  });

  test('a private app is off the app list and answers 404 everywhere without a key', async () => {
    const list = await (await fetch(`${h.base}/`)).text();
    assert.match(list, /Open/);
    assert.doesNotMatch(list, />Hidden<|href="hidden\//);
    for (const route of ['hidden', 'hidden/', 'hidden/app.json', 'hidden/latest.json', 'hidden/releases.json', 'hidden/releases/1.0.0.json',
      'hidden/releases/1.0.0/App-1.0.0.dmg', 'hidden/download', 'hidden/download/mac', 'hidden/appcast.xml', 'hidden/appcast-beta.xml', 'hidden/icon.png']) {
      const res = await fetch(`${h.base}/${route}`, { redirect: 'manual' });
      assert.equal(res.status, 404, route);
      assert.deepEqual(await json(res), { error: { code: 'not_found', message: 'Not found' } }, route);
    }
    // A made-up key, another app's link, or a token for another app get the same 404.
    const openLink = await json(await api(h, 'POST', '/api/apps/open/links', {}));
    const openToken = (await json(await api(h, 'POST', '/api/apps/open/tokens', { label: 'x' }))).token;
    assert.equal((await fetch(`${h.base}/hidden/appcast.xml?key=key_nope`)).status, 404);
    assert.equal((await fetch(`${h.base}/hidden/appcast.xml?key=${openLink.key}`)).status, 404);
    assert.equal((await fetch(`${h.base}/hidden/appcast.xml`, { headers: { authorization: `Bearer ${openToken}` } })).status, 404);
    // The alias host is private too.
    assert.equal((await raw(h, '/', { host: 'secret.example.test' })).status, 404);
  });

  test('making a link returns its key once, with the URLs that use it', async () => {
    assert.match(link.key, /^key_[A-Za-z0-9_-]{43}$/);
    assert.equal(link.label, 'Alice');
    assert.equal(link.expiresAt, null);
    assert.equal(link.expired, false);
    assert.equal(link.urls.page, `${PUBLIC_URL}/hidden/?key=${link.key}`);
    assert.equal(link.urls.download, `${PUBLIC_URL}/hidden/download?key=${link.key}`);
    assert.deepEqual(link.urls.feeds, { mac: `${PUBLIC_URL}/hidden/appcast.xml?key=${link.key}`, windows: `${PUBLIC_URL}/hidden/appcast-windows.xml?key=${link.key}` });
    assert.equal(link.urls.betaFeeds.mac, `${PUBLIC_URL}/hidden/appcast-beta.xml?key=${link.key}`);
    const listed = await json(await api(h, 'GET', '/api/apps/hidden/links'));
    assert.deepEqual(listed, [{ id: link.id, label: 'Alice', createdAt: link.createdAt, expiresAt: null, expired: false }]);
    const stored = await fs.readFile(path.join(h.dataDir, 'links.json'), 'utf8');
    assert.ok(!stored.includes(link.key), 'links.json keeps only a hash of the key');
  });

  test('the page, feed and JSON routes pass the key on in every URL', async () => {
    const q = `key=${link.key}`;
    const page = await fetch(local(h, link.urls.page), { headers: { 'user-agent': 'Macintosh' } });
    assert.equal(page.status, 200);
    assert.equal(page.headers.get('x-robots-tag'), 'noindex, nofollow');
    const html = await page.text();
    assert.match(html, new RegExp(`href="download/mac\\?${q}"`));
    assert.match(html, new RegExp(`href="\\?platform=windows&amp;${q}"`));
    assert.match(html, new RegExp(`href="releases/1\\.0\\.0/App-1\\.0\\.0\\.dmg\\?${q}"`));

    const feed = await (await fetch(local(h, link.urls.feeds.mac))).text();
    assert.match(feed, new RegExp(`<enclosure url="${PUBLIC_URL}/hidden/releases/1\\.1\\.0/App-1\\.1\\.0\\.dmg\\?${q}"`));

    const info = await json(await fetch(`${h.base}/hidden/app.json?${q}`));
    assert.equal(info.urls.page, link.urls.page);
    assert.equal(info.urls.feeds.windows, link.urls.feeds.windows);
    const releases = await json(await fetch(`${h.base}/hidden/releases.json?limit=1&${q}`));
    assert.equal(releases.releases[0].files[0].url, `${PUBLIC_URL}/hidden/releases/1.1.0/App-1.1.0.dmg?${q}`);
    assert.equal(releases.next, `${PUBLIC_URL}/hidden/releases.json?limit=1&before=1.1.0&${q}`);
    assert.equal((await json(await fetch(local(h, releases.next)))).releases[0].version, '1.0.0');

    const latest = await fetch(`${h.base}/hidden/download/mac?${q}`, { redirect: 'manual' });
    assert.equal(latest.status, 302);
    assert.equal(latest.headers.get('location'), `../releases/1.1.0/App-1.1.0.dmg?${q}`);
    const visitor = await fetch(`${h.base}/hidden/download?${q}`, { redirect: 'manual', headers: { 'user-agent': 'Windows NT 10.0' } });
    assert.equal(visitor.headers.get('location'), `releases/1.1.0/App-Setup-1.1.0.exe?${q}`);
    const slash = await fetch(`${h.base}/hidden?${q}`, { redirect: 'manual' });
    assert.equal(slash.status, 301);
    assert.equal(slash.headers.get('location'), `/hidden/?${q}`);
    assert.equal(slash.headers.get('cache-control'), 'private, max-age=3600');

    const file = await fetch(`${h.base}/hidden/releases/1.0.0/App-1.0.0.dmg?${q}`);
    assert.equal(file.status, 200);
    assert.equal(file.headers.get('cache-control'), 'private, max-age=31536000, immutable');
    assert.deepEqual(Buffer.from(await file.arrayBuffer()), dmg);
    // Public apps keep their shared caching.
    assert.equal((await fetch(`${h.base}/open/releases/1.0.0/App-1.0.0.dmg`)).headers.get('cache-control'), 'public, max-age=31536000, immutable');

    const alias = await raw(h, `/appcast.xml?${q}`, { host: 'secret.example.test' });
    assert.equal(alias.status, 200);
  });

  test('electron feeds carry the key on their relative URLs', async () => {
    assert.equal((await api(h, 'POST', '/api/apps', { name: 'hidden-electron', updater: 'electron', private: true })).status, 201);
    const zip = randomBytes(10);
    const res = await publish(h, 'hidden-electron', { version: '2.0.0' }, [
      { name: 'E-2.0.0.dmg', role: 'dmg', data: randomBytes(10) },
      { name: 'E-2.0.0-mac.zip', role: 'zip', data: zip },
    ]);
    assert.equal(res.status, 201);
    const made = await json(await api(h, 'POST', '/api/apps/hidden-electron/links', { label: 'updates' }));
    assert.equal(made.urls.feeds.mac, `${PUBLIC_URL}/hidden-electron/latest-mac.yml?key=${made.key}`);
    const yml = await (await fetch(local(h, made.urls.feeds.mac))).text();
    assert.match(yml, new RegExp(`url: "releases/2\\.0\\.0/E-2\\.0\\.0-mac\\.zip\\?key=${made.key}"`));
    assert.equal((await fetch(`${h.base}/hidden-electron/releases/2.0.0/E-2.0.0-mac.zip?key=${made.key}`)).status, 200);
  });

  test('a bearer token works too, and URLs then carry no key', async () => {
    for (const token of [ADMIN, publishToken, link.key]) {
      const res = await fetch(`${h.base}/hidden/appcast.xml`, { headers: { authorization: `Bearer ${token}` } });
      assert.equal(res.status, 200);
      const feed = await res.text();
      assert.match(feed, /App-1\.1\.0\.dmg"/);
      assert.doesNotMatch(feed, /key=/);
    }
  });

  test('a link that expired answers 403; a revoked one 404', async () => {
    const soon = await json(await api(h, 'POST', '/api/apps/hidden/links', { label: 'soon', expiresAt: new Date(Date.now() + 60_000).toISOString() }));
    assert.equal((await fetch(local(h, soon.urls.feeds.mac))).status, 200);
    // Move the expiry into the past through the store, which caches links.
    const links = await h.app.store.listLinks();
    await h.app.store.saveLinks(links.map((item) => (item.id === soon.id ? { ...item, expiresAt: new Date(Date.now() - 1000).toISOString() } : item)));
    const expired = await fetch(local(h, soon.urls.page));
    assert.equal(expired.status, 403);
    assert.equal((await json(expired)).error.code, 'link_expired');
    assert.equal((await fetch(`${h.base}/hidden/appcast.xml`, { headers: { authorization: `Bearer ${soon.key}` } })).status, 404);
    assert.equal((await json(await api(h, 'GET', '/api/apps/hidden/links'))).find((item: any) => item.id === soon.id).expired, true);

    assert.equal((await api(h, 'DELETE', `/api/apps/hidden/links/${soon.id}`)).status, 204);
    assert.equal((await fetch(local(h, soon.urls.page))).status, 404);
    assert.equal((await api(h, 'DELETE', `/api/apps/hidden/links/${soon.id}`)).status, 404);
  });

  test('links are admin only and check what they are given', async () => {
    assert.equal((await api(h, 'POST', '/api/apps/hidden/links', {}, publishToken)).status, 403);
    assert.equal((await api(h, 'GET', '/api/apps/hidden/links', undefined, publishToken)).status, 403);
    assert.equal((await api(h, 'GET', '/api/apps/hidden/links', undefined, link.key)).status, 401);
    for (const body of [{ expiresAt: 'tomorrow' }, { expiresAt: new Date(Date.now() - 1000).toISOString() }, { expiresAt: 5 }, { label: '' }]) {
      assert.equal((await api(h, 'POST', '/api/apps/hidden/links', body)).status, 400, JSON.stringify(body));
    }
    assert.equal((await api(h, 'POST', '/api/apps', { name: 'bad', updater: 'electron', private: 'yes' })).status, 400);
  });

  test('PATCH makes an app public or private', async () => {
    const opened = await json(await api(h, 'PATCH', '/api/apps/hidden', { private: false }));
    assert.equal(opened.private, false);
    assert.equal((await fetch(`${h.base}/hidden/appcast.xml`)).status, 200);
    assert.match(await (await fetch(`${h.base}/`)).text(), /Hidden/);
    // A public app ignores keys and gives out plain URLs.
    assert.doesNotMatch(await (await fetch(local(h, link.urls.feeds.mac))).text(), /key=/);
    const closed = await json(await api(h, 'PATCH', '/api/apps/hidden', { private: true }));
    assert.equal(closed.private, true);
    assert.equal((await fetch(`${h.base}/hidden/appcast.xml`)).status, 404);
    assert.equal((await api(h, 'PATCH', '/api/apps/hidden', { private: 1 })).status, 400);
  });

  test('the release scripts read a private app with APPS_TOKEN', async () => {
    const env = { ...process.env, APPS_TOKEN: publishToken };
    const published = await run('bash', [path.join(scripts, 'published.sh'), h.base, 'hidden', '1.1.0', 'windows'], { env });
    assert.equal(published.stdout.trim(), 'true');
    const missing = await run('bash', [path.join(scripts, 'published.sh'), h.base, 'hidden', '9.9.9', 'mac'], { env });
    assert.equal(missing.stdout.trim(), 'false');
    const feed = await run('bash', [path.join(scripts, 'check-feed.sh'), h.base, 'hidden', 'sparkle', 'mac', '1.1.0'], { env });
    assert.match(feed.stdout, /offers 1\.1\.0/);
    await assert.rejects(run('bash', [path.join(scripts, 'published.sh'), h.base, 'hidden', '1.1.0', 'mac'], { env: { ...process.env, APPS_TOKEN: '' } }));
  });
});

/** Holds reads of files whose path ends with `suffix` until the returned release() is called. */
function holdReads(suffix: string) {
  const readFile = fs.readFile;
  let release!: () => void;
  const held = new Promise<void>((resolve) => (release = resolve));
  fs.readFile = (async (...args: Parameters<typeof readFile>) => {
    const data = await readFile(...args);
    if (String(args[0]).endsWith(suffix)) await held;
    return data;
  }) as typeof readFile;
  return { release, restore: () => { fs.readFile = readFile; } };
}

describe('store caches', () => {
  test("a first read of app.json that finishes after a save doesn't undo it", async () => {
    const h = await startServer();
    try {
      assert.equal((await api(h, 'POST', '/api/apps', { name: 'flip', updater: 'electron' })).status, 201);
      // A new store over the same data starts with nothing cached, like after a restart.
      const store = new Store(h.dataDir);
      const app = (await new Store(h.dataDir).getApp('flip'))!;
      const hold = holdReads(`${path.sep}flip${path.sep}app.json`);
      try {
        const reading = store.getApp('flip');
        await store.saveApp({ ...app, private: true });
        hold.release();
        await reading;
      } finally {
        hold.restore();
      }
      assert.equal((await store.getApp('flip'))!.private, true);
    } finally {
      await h.close();
    }
  });

  test("a first read of releases that finishes after a save doesn't undo it", async () => {
    const h = await startServer();
    try {
      assert.equal((await api(h, 'POST', '/api/apps', { name: 'rel', updater: 'electron' })).status, 201);
      assert.equal((await publish(h, 'rel', { version: '1.0.0' }, [
        { name: 'R.dmg', role: 'dmg', data: randomBytes(5) },
        { name: 'R-mac.zip', role: 'zip', data: randomBytes(5) },
      ])).status, 201);
      const store = new Store(h.dataDir);
      const release = (await new Store(h.dataDir).getRelease('rel', '1.0.0'))!;
      const hold = holdReads('release.json');
      try {
        const reading = store.listReleases('rel');
        await store.saveRelease('rel', { ...release, withdrawn: true });
        hold.release();
        await reading;
      } finally {
        hold.restore();
      }
      assert.equal((await store.getRelease('rel', '1.0.0'))!.withdrawn, true);
    } finally {
      await h.close();
    }
  });

  test("a first read that finishes after a save doesn't bring a revoked link back", async () => {
    const h = await startServer();
    try {
      const store = h.app.store;
      const link = { id: 'a', hash: '00', app: 'x', label: 'l', createdAt: new Date().toISOString(), expiresAt: null };
      await fs.writeFile(path.join(h.dataDir, 'links.json'), JSON.stringify([link]));
      // Hold the cold read of links.json until a revocation has saved.
      const hold = holdReads('links.json');
      try {
        const reading = store.listLinks();
        await store.saveLinks([]);
        hold.release();
        await reading;
      } finally {
        hold.restore();
      }
      assert.deepEqual(await store.listLinks(), []);
    } finally {
      await h.close();
    }
  });
});
