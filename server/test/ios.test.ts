import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { after, before, describe, test } from 'node:test';
import { PUBLIC_URL, api, publish, sparkleKeys, startServer } from './helpers.ts';
import type { Harness } from './helpers.ts';

const json = async (res: Response) => (await res.json()) as any;
const IPHONE_UA = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1';
const MAC_UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15';

/** The manifest URL inside an itms-services link found in a page or in JSON. */
function manifestUrl(link: string): string {
  const url = new URL(link.replaceAll('&amp;', '&'));
  assert.equal(url.protocol, 'itms-services:');
  assert.equal(url.searchParams.get('action'), 'download-manifest');
  return url.searchParams.get('url')!;
}

describe('iOS releases', () => {
  let h: Harness;
  const keys = sparkleKeys();
  const page = async (path: string, ua: string) => (await fetch(`${h.base}${path}`, { headers: { 'user-agent': ua } })).text();
  const mac = (app: string, version: string) => {
    const data = randomBytes(300);
    return publish(h, app, { version, edSignature: keys.sign(data) }, [{ name: `App-${version}.dmg`, role: 'dmg', data }]);
  };
  const ios = (app: string, version: string, extra: Record<string, unknown> = {}, name = `App-${version}.ipa`, data = randomBytes(400)) =>
    publish(h, app, { version, platform: 'ios', bundleIdentifier: 'dev.example.App', minimumSystemVersion: '18.0', ...extra }, [{ name, role: 'ipa', data }]);

  before(async () => {
    h = await startServer();
    for (const [name, extra] of [['both', {}], ['secret', { private: true }], ['phone', {}], ['early', {}], ['split', {}], ['maconly', {}]] as const) {
      const res = await api(h, 'POST', '/api/apps', { name, title: `R&D ${name}`, updater: 'sparkle', sparklePublicKey: keys.publicKey, ...extra });
      assert.equal(res.status, 201);
    }
    assert.equal((await mac('both', '1.0.0')).status, 201);
    assert.equal((await mac('maconly', '1.0.0')).status, 201);
  });
  after(async () => {
    await h.close();
  });

  test('checks what an iOS upload holds', async () => {
    const code = async (res: Response) => [res.status, (await json(res)).error.code];
    assert.deepEqual(await code(await ios('phone', '1.0.0', { bundleIdentifier: undefined })), [400, 'invalid_bundle_identifier']);
    assert.deepEqual(await code(await ios('phone', '1.0.0', { bundleIdentifier: 'a<b>.c' })), [400, 'invalid_bundle_identifier']);
    assert.deepEqual(await code(await ios('phone', '1.0.0', { edSignature: keys.sign(Buffer.from('x')) })), [400, 'invalid_signature']);
    assert.deepEqual(await code(await ios('phone', '1.0.0', {}, 'App.zip')), [400, 'invalid_files']);
    const data = randomBytes(10);
    assert.deepEqual(await code(await publish(h, 'phone', { version: '1.0.0', edSignature: keys.sign(data), bundleIdentifier: 'a.b' }, [{ name: 'a.dmg', role: 'dmg', data }])), [400, 'invalid_bundle_identifier']);
  });

  test('joins the Mac release, with no Sparkle signature and no feed entry', async () => {
    const ipa = randomBytes(500);
    const res = await ios('both', '1.0.0', {}, 'App-1.0.0.ipa', ipa);
    assert.equal(res.status, 201, await res.clone().text());
    const release = await json(res);
    assert.deepEqual(Object.keys(release.platforms), ['mac', 'ios']);
    assert.equal(release.platforms.ios.bundleIdentifier, 'dev.example.App');
    assert.equal((await ios('both', '1.0.0')).status, 409);

    assert.ok(!(await (await fetch(`${h.base}/both/appcast.xml`)).text()).includes('.ipa'));
    const info = await json(await fetch(`${h.base}/both/app.json`));
    assert.deepEqual(info.platforms, ['mac', 'ios']);
    assert.deepEqual(Object.keys(info.urls.feeds), ['mac']);

    const latest = await json(await fetch(`${h.base}/both/latest.json?platform=ios`));
    assert.equal(latest.version, '1.0.0');
    assert.equal(manifestUrl(latest.installUrl), `${PUBLIC_URL}/both/releases/1.0.0/manifest.plist`);
    const file = await fetch(`${h.base}/both/download/ios`);
    assert.deepEqual(Buffer.from(await file.arrayBuffer()), ipa);
  });

  test('serves the manifest iOS installs from', async () => {
    const res = await fetch(`${h.base}/both/releases/1.0.0/manifest.plist`);
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-type') ?? '', /xml/);
    const xml = await res.text();
    assert.ok(xml.includes(`<string>${PUBLIC_URL}/both/releases/1.0.0/App-1.0.0.ipa</string>`));
    assert.ok(xml.includes('<key>bundle-identifier</key><string>dev.example.App</string>'));
    assert.ok(xml.includes('<key>bundle-version</key><string>100000000</string>'));
    assert.ok(xml.includes('<string>R&amp;D both</string>'));
    assert.equal((await fetch(`${h.base}/maconly/releases/1.0.0/manifest.plist`)).status, 404);
    assert.equal((await fetch(`${h.base}/both/releases/9.0.0/manifest.plist`)).status, 404);

    await api(h, 'POST', '/api/apps/both/releases/1.0.0/withdraw');
    assert.equal((await fetch(`${h.base}/both/releases/1.0.0/manifest.plist`)).status, 404);
    await api(h, 'POST', '/api/apps/both/releases/1.0.0/restore');
  });

  test("the manifest has the build the release was published with, not the version's default", async () => {
    assert.equal((await api(h, 'POST', '/api/apps', { name: 'custom', title: 'Custom', updater: 'sparkle', sparklePublicKey: keys.publicKey })).status, 201);
    assert.equal((await ios('custom', '2.0.0-beta.3', { build: 4711 })).status, 201);
    const xml = await (await fetch(`${h.base}/custom/releases/2.0.0-beta.3/manifest.plist`)).text();
    assert.ok(xml.includes('<key>bundle-version</key><string>4711</string>'), xml);
  });

  test('the page installs on an iPhone, and says where to go anywhere else', async () => {
    const phone = await page('/both/', IPHONE_UA);
    const button = /<a class="button" id="install" href="([^"]+)">/.exec(phone);
    assert.ok(button, phone);
    assert.equal(manifestUrl(button[1]!), `${PUBLIC_URL}/both/releases/1.0.0/manifest.plist`);
    assert.ok(phone.includes('iOS 18 or later'));
    assert.ok(phone.includes('Also for Mac'));
    assert.ok(!phone.includes('Open this page on'));

    const onMac = await page('/both/', MAC_UA);
    assert.ok(onMac.includes('Download for Mac'));
    assert.ok(onMac.includes('Also for iPhone and iPad'));
    const asked = await page('/both/?platform=ios', MAC_UA);
    assert.match(asked, /id="install" hidden/);
    assert.ok(asked.includes('Open this page on your iPhone or iPad'));

    const res = await fetch(`${h.base}/both/download`, { headers: { 'user-agent': IPHONE_UA }, redirect: 'manual' });
    assert.equal(res.headers.get('location'), './?platform=ios');
    assert.ok(!(await page('/maconly/', MAC_UA)).includes('<script'));
  });

  test('an iPhone gets the beta it asked for, and earlier versions install too', async () => {
    assert.equal((await ios('early', '1.0.0')).status, 201);
    assert.equal((await ios('early', '1.1.0')).status, 201);
    assert.equal((await ios('early', '1.2.0-beta.1')).status, 201);
    const installs = (html: string, attribute: string) => [...html.matchAll(new RegExp(` ${attribute}="(itms-services[^"]+)"`, 'g'))].map((match) => /releases\/([^/]+)/.exec(manifestUrl(match[1]!))![1]);
    const res = await fetch(`${h.base}/early/download?channel=beta`, { headers: { 'user-agent': IPHONE_UA }, redirect: 'manual' });
    assert.equal(res.headers.get('location'), './?platform=ios&channel=beta');
    assert.deepEqual(installs(await page('/early/?platform=ios&channel=beta', IPHONE_UA), 'href'), ['1.2.0-beta.1', '1.1.0', '1.0.0']);
    assert.deepEqual(installs(await page('/early/', IPHONE_UA), 'href'), ['1.1.0', '1.0.0']);
    // An iPad looks like a Mac here. The page's script turns these into the links.
    const pad = await page('/early/?platform=ios', MAC_UA);
    assert.deepEqual([installs(pad, 'href'), installs(pad, 'data-install')], [['1.1.0'], ['1.0.0']]);
    assert.ok(pad.includes('href="releases/1.0.0/App-1.0.0.ipa"'));
    // It can only change links that come before it.
    assert.ok(pad.indexOf('<script>') > pad.lastIndexOf('data-install='));
    assert.ok(pad.indexOf('<script>') > pad.indexOf('id="open"'));
    // Other platforms' pages never show a beta.
    assert.equal((await mac('both', '3.0.0-beta.1')).status, 201);
    assert.ok(!(await page('/both/?platform=mac&channel=beta', MAC_UA)).includes('3.0.0-beta.1'));
    assert.equal((await fetch(`${h.base}/both/?platform=ios&channel=nightly`)).status, 400);
  });

  test('a private app with only betas keeps its key and channel all the way', async () => {
    const created = await api(h, 'POST', '/api/apps', { name: 'hush', title: 'Hush', updater: 'sparkle', sparklePublicKey: keys.publicKey, private: true });
    assert.equal(created.status, 201);
    assert.equal((await ios('hush', '1.0.0-beta.1')).status, 201);
    assert.equal((await ios('hush', '1.0.0-beta.2')).status, 201);
    const { key } = await json(await api(h, 'POST', '/api/apps/hush/links', { label: 'x' }));
    const manifest = (version: string) => `${PUBLIC_URL}/hush/releases/${version}/manifest.plist?key=${key}`;
    const follow = async (ua: string) => {
      const res = await fetch(`${h.base}/hush/download?channel=beta&key=${key}`, { headers: { 'user-agent': ua }, redirect: 'manual' });
      assert.equal(res.status, 302);
      return page(`/hush/${res.headers.get('location')!.slice(2)}`, ua);
    };
    const phone = await follow(IPHONE_UA);
    assert.equal(manifestUrl(/id="install" href="([^"]+)"/.exec(phone)![1]!), manifest('1.0.0-beta.2'));
    const pad = await follow(MAC_UA);
    assert.equal(manifestUrl(/id="install" hidden href="([^"]+)"/.exec(pad)![1]!), manifest('1.0.0-beta.2'));
    assert.equal(manifestUrl(/data-install="([^"]+)"/.exec(pad)![1]!), manifest('1.0.0-beta.1'));
    assert.equal((await fetch(manifest('1.0.0-beta.1').replace(PUBLIC_URL, h.base))).status, 200);
    assert.ok((await page(`/hush/?key=${key}`, IPHONE_UA)).includes('No releases yet'));

    // With a Mac release too, an iPad starts on the Mac page and its script moves it to this one.
    assert.equal((await mac('hush', '0.9.0')).status, 201);
    const start = await page(`/hush/?channel=beta&key=${key}`, MAC_UA);
    const moved = /data-ios="([^"]+)"/.exec(start)![1]!.replaceAll('&amp;', '&');
    assert.equal(moved, `?platform=ios&channel=beta&key=${key}`);
    assert.ok((await page(`/hush/${moved}`, MAC_UA)).includes('Version 1.0.0-beta.2'));
  });

  test('/download tells an iPad from a Mac, and sends everything else straight to the file', async () => {
    for (const version of ['1.0.0', '1.1.0-beta.1']) for (const publishIt of [mac, ios]) assert.equal((await publishIt('split', version)).status, 201);
    const get = (query: string, ua: string) => fetch(`${h.base}/split/download${query}`, { headers: { 'user-agent': ua }, redirect: 'manual' });
    const res = await get('', MAC_UA);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('vary'), 'User-Agent');
    const html = await res.text();
    assert.match(html, /id="file" href="releases\/1\.0\.0\/App-1\.0\.0\.dmg" data-ios="\.\/\?platform=ios"/);
    const hash = createHash('sha256').update(/<script>(.*?)<\/script>/s.exec(html)![1]!).digest('base64');
    assert.ok(res.headers.get('content-security-policy')!.includes(`script-src 'sha256-${hash}'`));
    assert.match(await (await get('?channel=beta', MAC_UA)).text(), /App-1\.1\.0-beta\.1\.dmg" data-ios="\.\/\?platform=ios&amp;channel=beta"/);
    for (const ua of ['curl/8.7.1', 'Updater/1 CFNetwork/3826 Darwin/24.6.0']) {
      const direct = await get('', ua);
      assert.deepEqual([direct.status, direct.headers.get('location')], [302, 'releases/1.0.0/App-1.0.0.dmg']);
    }
    // Without an iOS release there's nothing to tell apart.
    const only = await fetch(`${h.base}/maconly/download`, { headers: { 'user-agent': MAC_UA }, redirect: 'manual' });
    assert.deepEqual([only.status, only.headers.get('location')], [302, 'releases/1.0.0/App-1.0.0.dmg']);
  });

  test('/download keeps the key and channel when only iOS has the newer beta', async () => {
    const created = await api(h, 'POST', '/api/apps', { name: 'apart', title: 'Apart', updater: 'sparkle', sparklePublicKey: keys.publicKey, private: true });
    assert.equal(created.status, 201);
    assert.equal((await mac('apart', '1.0.0')).status, 201);
    assert.equal((await ios('apart', '1.1.0-beta.1')).status, 201);
    const { key } = await json(await api(h, 'POST', '/api/apps/apart/links', { label: 'x' }));
    const get = (path: string) => fetch(`${h.base}/apart/${path}`, { headers: { 'user-agent': MAC_UA }, redirect: 'manual' });
    const dmg = `releases/1.0.0/App-1.0.0.dmg?key=${key}`;

    const html = (await (await get(`download?channel=beta&key=${key}`)).text()).replaceAll('&amp;', '&');
    assert.ok(html.includes(`href="${dmg}" data-ios="./?platform=ios&channel=beta&key=${key}"`));
    assert.ok((await (await get(`?platform=ios&channel=beta&key=${key}`)).text()).includes('Version 1.1.0-beta.1'));
    // The stable channel has nothing for an iPad, and /download/mac always gives the Mac file.
    assert.equal((await get(`download?key=${key}`)).headers.get('location'), dmg);
    for (const query of ['', 'channel=beta&']) assert.equal((await get(`download/mac?${query}key=${key}`)).headers.get('location'), `../${dmg}`);
    assert.equal((await get('download?channel=beta')).status, 404);
  });

  test('an iPad finds the iOS page of an app that has no Mac release', async () => {
    assert.equal((await api(h, 'POST', '/api/apps', { name: 'winpad', title: 'Winpad', updater: 'sparkle', sparklePublicKey: keys.publicKey })).status, 201);
    const data = randomBytes(300);
    assert.equal((await publish(h, 'winpad', { version: '1.0.0', platform: 'windows', edSignature: keys.sign(data) }, [{ name: 'App-Setup-1.0.0.exe', role: 'installer', data }])).status, 201);
    assert.equal((await ios('winpad', '1.0.0')).status, 201);
    const download = await fetch(`${h.base}/winpad/download`, { headers: { 'user-agent': MAC_UA }, redirect: 'manual' });
    assert.equal(download.headers.get('location'), './');
    for (const path of ['/winpad/', '/winpad/?platform=mac']) {
      const html = await page(path, MAC_UA);
      assert.ok(html.includes('Download for Windows'));
      assert.match(html, /data-ios="\?platform=ios"><\/span><script>/);
    }
    // A page that was asked for stays.
    for (const path of ['/winpad/?platform=windows', '/both/?platform=mac']) assert.ok(!(await page(path, MAC_UA)).includes('<script'));
  });

  test("the page's script is the one its security policy allows", async () => {
    for (const path of ['/both/', '/both/?platform=ios']) {
      const res = await fetch(`${h.base}${path}`, { headers: { 'user-agent': MAC_UA } });
      const script = /<script>(.*?)<\/script>/s.exec(await res.text())![1]!;
      const hash = createHash('sha256').update(script).digest('base64');
      assert.ok(res.headers.get('content-security-policy')!.includes(`script-src 'sha256-${hash}'`));
    }
  });

  test('a private app carries its key all the way to the file', async () => {
    assert.equal((await mac('secret', '1.0.0')).status, 201);
    assert.equal((await ios('secret', '1.0.0')).status, 201);
    const { key } = await json(await api(h, 'POST', '/api/apps/secret/links', { label: 'x' }));
    assert.equal((await fetch(`${h.base}/secret/releases/1.0.0/manifest.plist`)).status, 404);

    const html = await page(`/secret/?key=${key}`, IPHONE_UA);
    const manifest = manifestUrl(/id="install" href="([^"]+)"/.exec(html)![1]!);
    assert.equal(manifest, `${PUBLIC_URL}/secret/releases/1.0.0/manifest.plist?key=${key}`);
    const xml = await (await fetch(manifest.replace(PUBLIC_URL, h.base))).text();
    const ipa = /<string>(https[^<]+\.ipa[^<]*)<\/string>/.exec(xml)![1]!;
    assert.equal((await fetch(ipa.replace(PUBLIC_URL, h.base))).status, 200);
  });

  test('an app can ship for iOS only', async () => {
    assert.equal((await ios('phone', '1.0.0')).status, 201);
    assert.equal((await ios('phone', '1.1.0')).status, 201);
    const phone = await page('/phone/', IPHONE_UA);
    assert.equal(phone.match(/itms-services:/g)!.length, 2, 'the latest version and the earlier one');
    assert.ok((await page('/phone/', MAC_UA)).includes('Open this page on your iPhone or iPad'));
  });
});
