import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { DEFAULT_LINK_EXPIRY, parseExpiry } from "../src/commands/manage.js";
import { SPARKLE_SERVICE } from "../src/secrets.js";
import { startFakeServer, type FakeServer } from "./fake-server.js";
import { harness } from "./helpers.js";

let server: FakeServer;
before(async () => { server = await startFakeServer(); });
after(async () => { await server.close(); });

async function loggedIn() {
  const h = await harness({ stdin: `${server.adminToken}\n` });
  assert.equal((await h.run("remote", "add", "moulik", server.url)).code, 0);
  assert.equal((await h.run("login", "moulik", "--token-stdin")).code, 0);
  return h;
}

test("parseExpiry takes lengths, dates and never", () => {
  const now = Date.parse("2026-12-07T00:00:00Z");
  assert.equal(parseExpiry("30d", now), "2027-01-06T00:00:00.000Z");
  assert.equal(parseExpiry("12h", now), "2026-12-07T12:00:00.000Z");
  assert.equal(parseExpiry("2w", now), "2026-12-21T00:00:00.000Z");
  assert.equal(parseExpiry("90m", now), "2026-12-07T01:30:00.000Z");
  assert.equal(parseExpiry("2027-01-31", now), "2027-01-31T00:00:00.000Z");
  assert.equal(parseExpiry("never", now), null);
  assert.equal(parseExpiry("NEVER", now), null);
  for (const bad of ["0d", "soon", "30", "2026-01-01", "-1d"]) assert.throws(() => parseExpiry(bad, now), /--expires/, bad);
  assert.equal(DEFAULT_LINK_EXPIRY, "30d");
});

test("create --private makes a never-expiring updates link and puts it in the feed URLs", async () => {
  const h = await loggedIn();
  try {
    const result = await h.run("create", "secret-app", "--remote", "moulik", "--updater", "sparkle", "--platforms", "mac,windows", "--private", "--json");
    assert.equal(result.code, 0, result.stderr);
    const body = JSON.parse(result.stdout);
    assert.equal(body.app.private, true);
    assert.equal(server.apps.get("secret-app")!.private, true);
    assert.equal(body.updatesLink.label, "updates");
    assert.equal(body.updatesLink.expiresAt, null);
    const key = body.updatesLink.key as string;
    assert.equal(body.feeds.mac, `${server.url}/secret-app/appcast.xml?key=${key}`);
    assert.equal(body.feeds.windows, `${server.url}/secret-app/appcast-windows.xml?key=${key}`);

  } finally {
    await h.cleanup();
  }
  const electron = await loggedIn();
  try {
    const human = await electron.run("create", "secret-two", "--remote", "moulik", "--updater", "electron", "--private");
    assert.equal(human.code, 0, human.stderr);
    assert.match(human.stdout, /secret-two is private/);
    assert.match(human.stdout, /url: http:\/\/127\.0\.0\.1:\d+\/secret-two\/\?key=key_/);
    assert.match(human.stdout, /answers 404 without a key/);
  } finally {
    await electron.cleanup();
  }
});

test("link create, list and revoke", async () => {
  const h = await loggedIn();
  try {
    assert.equal((await h.run("create", "linked", "--remote", "moulik", "--updater", "sparkle", "--private")).code, 0);
    const made = await h.run("link", "create", "--label", "Alice", "--expires", "7d");
    assert.equal(made.code, 0, made.stderr);
    assert.match(made.stdout, /Link "Alice" for linked on moulik, expires \d{4}-\d{2}-\d{2} \d{2}:\d{2} UTC/);
    const page = /Page:\s+(\S+)/.exec(made.stdout)![1]!;
    assert.match(page, /\/linked\/\?key=key_/);
    const feed = /macOS feed:\s+(\S+)/.exec(made.stdout)![1]!;
    assert.match(feed, /\/linked\/appcast\.xml\?key=key_/);
    assert.doesNotMatch(made.stdout, /Windows feed/, "only the platforms apps.json builds");
    assert.match(made.stdout, /needs a link that never expires/);
    assert.equal((await fetch(feed)).status, 200);
    assert.equal((await fetch(feed.replace(/\?key=.*/, ""))).status, 404);

    const listed = JSON.parse((await h.run("link", "list", "--json")).stdout);
    const alice = listed.links.find((link: { label: string }) => link.label === "Alice");
    assert.equal(alice.expired, false);
    assert.ok(!("key" in alice));
    const table = await h.run("link", "list");
    assert.match(table.stdout, /^ID\s+LABEL\s+CREATED\s+EXPIRES/m);
    assert.match(table.stdout, /updates\s+.*never$/m);

    const revoked = await h.run("link", "revoke", alice.id);
    assert.equal(revoked.code, 0, revoked.stderr);
    assert.equal((await fetch(feed)).status, 404);
    assert.equal((await h.run("link", "revoke", alice.id)).code, 1);

    assert.equal((await h.run("link", "create", "--expires", "whenever")).code, 2);
    assert.equal((await h.run("link")).code, 2);
  } finally {
    await h.cleanup();
  }
});

test("visibility shows and changes whether an app is private", async () => {
  const h = await loggedIn();
  try {
    assert.equal((await h.run("create", "flip", "--remote", "moulik", "--updater", "electron")).code, 0);
    assert.match((await h.run("visibility")).stdout, /flip is public\./);
    const linkOnPublic = await h.run("link", "create");
    assert.match(linkOnPublic.stdout, /flip is public, so it doesn't need a link/);

    const closed = await h.run("visibility", "private");
    assert.equal(closed.code, 0, closed.stderr);
    assert.match(closed.stdout, /flip is private\./);
    assert.match(closed.stdout, /apps link create --label updates --expires never/);
    assert.equal(server.apps.get("flip")!.private, true);
    assert.deepEqual(JSON.parse((await h.run("visibility", "--json")).stdout), { app: "flip", remote: "moulik", visibility: "private" });

    // status still reads the private feed, with the admin token.
    const status = await h.run("status", "--json");
    assert.equal(JSON.parse(status.stdout).platforms[0].feed.url, `${server.url}/flip/latest-mac.yml`);

    assert.match((await h.run("visibility", "public")).stdout, /flip is public again/);
    assert.equal(server.apps.get("flip")!.private, false);
    assert.equal((await h.run("visibility", "secret")).code, 2);
  } finally {
    await h.cleanup();
  }
});

test("a publish token can't make links or change visibility", async () => {
  const admin = await loggedIn();
  try {
    assert.equal((await admin.run("create", "guarded", "--remote", "moulik", "--updater", "electron", "--private")).code, 0);
    const token = JSON.parse((await admin.run("token", "create", "--json")).stdout).token;
    const ci = await harness({ env: { APPS_TOKEN: token } });
    try {
      await ci.run("remote", "add", "moulik", server.url);
      for (const args of [["link", "create"], ["link", "list"], ["visibility", "public"]]) {
        const result = await ci.run(...args, "--app", "guarded", "--remote", "moulik");
        assert.equal(result.code, 3, args.join(" "));
        assert.match(result.stderr, /needs the admin token/);
      }
      // Reading a private app's releases works with its publish token.
      const releases = await ci.run("releases", "--app", "guarded", "--remote", "moulik");
      assert.equal(releases.code, 0, releases.stderr);
    } finally {
      await ci.cleanup();
    }
  } finally {
    await admin.cleanup();
  }
});

test("create --private on a server from before private apps keeps the Sparkle key", async () => {
  const h = await loggedIn();
  server.legacyNoPrivate = true;
  try {
    const result = await h.run("create", "old-server", "--remote", "moulik", "--updater", "sparkle", "--private");
    assert.equal(result.code, 1);
    assert.match(result.stderr, /from before private apps/);
    assert.ok(await h.secrets.get(SPARKLE_SERVICE, "moulik/old-server"), "the key that the server now holds stays in the keychain");
    server.legacyNoPrivate = false;
    const again = await h.run("create", "old-server", "--remote", "moulik", "--updater", "sparkle", "--private");
    assert.equal(again.code, 0, again.stderr);
    assert.match(again.stderr, /already exists on moulik and is public/);
  } finally {
    server.legacyNoPrivate = false;
    await h.cleanup();
  }
});
