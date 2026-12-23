import { hasPlatform, platformPublishedAt, releasePlatforms, releasesOf, type ApiClient, type Release } from "../api.js";
import { checkAppName, feedName, isPlatform, PLATFORMS, PLATFORM_NAMES, platformsOf, readAppFile, type Platform, type Updater } from "../appfile.js";
import { getRemote, loadConfig } from "../config.js";
import { client, formatBytes, formatDate, requireAdmin, table, type Deps, type Out } from "../context.js";
import { CliError, EXIT, usage } from "../errors.js";
import { readIcon } from "../icon.js";
import { channelOf, defaultBuild, isChannel, normalizeVersion, type Channel } from "../version.js";

interface Target {
  app: string;
  remote: string;
  url: string;
  updater?: Updater;
  /** The platforms apps.json builds, when run inside the app's repo. */
  platforms?: Platform[];
}

async function target(deps: Deps, options: { dir: string; app?: string; remote?: string }): Promise<Target> {
  if (options.app || options.remote) {
    if (!options.app || !options.remote) throw usage("Pass both --app and --remote, or run inside an app repo.");
    const remote = getRemote(await loadConfig(deps.env), options.remote);
    return { app: checkAppName(options.app), remote: options.remote, url: remote.url };
  }
  const file = await readAppFile(options.dir);
  return { app: file.app, remote: file.remote.name, url: file.remote.url, updater: file.updater, platforms: platformsOf(file) };
}

/** Releases newest first: with the API when logged in, else from the public list. */
async function loadReleases(api: ApiClient, app: string): Promise<{ releases: Release[]; updater?: Updater; source: "api" | "public" }> {
  if (api.token) {
    const info = await api.getApp(app);
    return { releases: releasesOf(info), updater: info.updater, source: "api" };
  }
  return { releases: await publicReleases(api, app), source: "public" };
}

/**
 * Every live release, betas included, from the public releases.json, following
 * its `next` links. Servers from before paging answer with the whole list as an array.
 */
export async function publicReleases(api: ApiClient, app: string): Promise<Release[]> {
  const releases: Release[] = [];
  let path: string | null = `/${encodeURIComponent(app)}/releases.json?limit=100&channel=beta`;
  for (let page = 0; path !== null; page += 1) {
    if (page >= 1000) throw new CliError(`${app}'s releases.json on ${api.remoteName} keeps returning more pages.`, EXIT.failure);
    const text = await api.publicText(path);
    if (text === null) {
      if (page === 0) throw new CliError(`${app} doesn't exist on ${api.remoteName}.`, EXIT.failure, "NOT_FOUND");
      throw new CliError(`${api.url(path)} went missing while paging.`, EXIT.failure);
    }
    const body = JSON.parse(text) as unknown;
    releases.push(...releasesOf(body));
    const next = Array.isArray(body) ? null : (body as { next?: unknown })?.next;
    // `next` is an absolute URL on the server's public address. Ask the same remote for it.
    path = typeof next === "string" && next ? (({ pathname, search }) => pathname + search)(new URL(next)) : null;
  }
  return releases;
}

function sortNewestFirst(releases: Release[]): Release[] {
  return [...releases].sort((a, b) => b.build - a.build);
}

/** The newest live release a channel offers for the platform. The beta channel also offers stable releases. */
function latestLive(releases: Release[], platform: Platform, channel: Channel): Release | undefined {
  return sortNewestFirst(releases).find((release) =>
    !release.withdrawn && hasPlatform(release, platform) && (channel === "beta" || channelOf(release.version) === "stable"));
}

export async function releasesCommand(deps: Deps, out: Out, options: { dir: string; app?: string; remote?: string }): Promise<void> {
  const where = await target(deps, options);
  const api = await client(deps, where.remote, where.url);
  const { releases } = await loadReleases(api, where.app);
  const sorted = sortNewestFirst(releases);
  const human = sorted.length
    ? table([
      ["VERSION", "BUILD", "PUBLISHED", "PLATFORMS", "STATUS"],
      ...sorted.map((release) => [
        release.version,
        String(release.build),
        formatDate(release.publishedAt),
        releasePlatforms(release).join(", "),
        release.withdrawn ? "withdrawn" : "live",
      ]),
    ])
    : [`${where.app} has no releases on ${where.remote} yet.`];
  out.result(human, { app: where.app, remote: where.remote, releases: sorted });
}

export async function withdrawCommand(
  deps: Deps,
  out: Out,
  positionals: string[],
  options: { dir: string; app?: string; remote?: string; withdraw: boolean },
): Promise<void> {
  const verb = options.withdraw ? "withdraw" : "restore";
  if (positionals.length !== 1) throw usage(`Usage: apps ${verb} <version>`);
  const version = normalizeVersion(positionals[0]!);
  const where = await target(deps, options);
  const api = await client(deps, where.remote, where.url);
  await requireAdmin(deps, api);
  const release = await api.setWithdrawn(where.app, version, options.withdraw);
  out.result(
    options.withdraw
      ? `Withdrew ${where.app} ${version}. It's out of the feed and the download page; copies that already updated keep it.`
      : `Restored ${where.app} ${version}.`,
    { app: where.app, remote: where.remote, release },
  );
}

export async function tokenCommand(
  deps: Deps,
  out: Out,
  positionals: string[],
  options: { dir: string; app?: string; remote?: string; label?: string },
): Promise<void> {
  const [action, ...rest] = positionals;
  const where = await target(deps, options);
  const api = await client(deps, where.remote, where.url);
  await requireAdmin(deps, api);

  if (action === "create") {
    if (rest.length) throw usage("Usage: apps token create [--label L]");
    const label = options.label?.trim() || "manual";
    const created = await api.createToken(where.app, label);
    out.result(
      [`Publish token for ${where.app} on ${where.remote} (shown only once):`, created.token],
      { app: where.app, remote: where.remote, id: created.id, label, token: created.token },
    );
    return;
  }
  if (action === "list" || action === "ls") {
    const tokens = await api.listTokens(where.app);
    out.result(
      tokens.length ? table([["ID", "LABEL", "CREATED"], ...tokens.map((token) => [token.id, token.label, formatDate(token.createdAt)])]) : [`No publish tokens for ${where.app}.`],
      { app: where.app, remote: where.remote, tokens },
    );
    return;
  }
  if (action === "revoke" || action === "rm") {
    if (rest.length !== 1) throw usage("Usage: apps token revoke <id>");
    await api.revokeToken(where.app, rest[0]!);
    out.result(`Revoked token ${rest[0]}.`, { app: where.app, remote: where.remote, id: rest[0], revoked: true });
    return;
  }
  throw usage("Usage: apps token create|list|revoke");
}

const DURATION_UNITS: Record<string, number> = { m: 60_000, h: 3_600_000, d: 86_400_000, w: 7 * 86_400_000 };

/** --expires 30d, 12h, 2w or 90m from now, a date like 2027-01-31, or never (null). */
export function parseExpiry(value: string, now = Date.now()): string | null {
  const trimmed = value.trim().toLowerCase();
  if (trimmed === "never") return null;
  const duration = /^(\d{1,5})([mhdw])$/.exec(trimmed);
  if (duration) {
    const amount = Number(duration[1]);
    if (amount === 0) throw usage("--expires must be in the future.");
    return new Date(now + amount * DURATION_UNITS[duration[2]!]!).toISOString();
  }
  if (/^\d{4}-\d{2}-\d{2}([T ][\d:.]+(Z|[+-]\d{2}:?\d{2})?)?$/i.test(value.trim())) {
    const time = Date.parse(value.trim());
    if (Number.isFinite(time)) {
      if (time <= now) throw usage("--expires must be in the future.");
      return new Date(time).toISOString();
    }
  }
  throw usage(`--expires takes a length like 30d, 12h or 2w, a date like 2027-01-31, or never; not "${value}".`);
}

/** How long a link lasts when --expires isn't given. */
export const DEFAULT_LINK_EXPIRY = "30d";

function describeExpiry(expiresAt: string | null): string {
  return expiresAt ? `expires ${formatDate(expiresAt)} UTC` : "never expires";
}

export async function linkCommand(
  deps: Deps,
  out: Out,
  positionals: string[],
  options: { dir: string; app?: string; remote?: string; label?: string; expires?: string },
): Promise<void> {
  const [action, ...rest] = positionals;
  if (action !== "create" && action !== "list" && action !== "ls" && action !== "revoke" && action !== "rm") {
    throw usage("Usage: apps link create [--label L] [--expires 30d|never] | apps link list | apps link revoke <id>");
  }
  if (action === "create" && rest.length) throw usage("Usage: apps link create [--label L] [--expires 30d|never]");
  if ((action === "revoke" || action === "rm") && rest.length !== 1) throw usage("Usage: apps link revoke <id>");
  // Check the arguments before asking the server anything.
  const expiresAt = action === "create" ? parseExpiry(options.expires ?? DEFAULT_LINK_EXPIRY) : null;
  const where = await target(deps, options);
  const api = await client(deps, where.remote, where.url);
  await requireAdmin(deps, api);

  if (action === "create") {
    const label = options.label?.trim() || "link";
    const app = await api.getApp(where.app);
    const link = await api.createLink(where.app, { label, expiresAt });
    const platforms = where.platforms ?? PLATFORMS;
    const lines = [
      `Link "${label}" for ${where.app} on ${where.remote}, ${describeExpiry(link.expiresAt)}. Its key is shown only this once.`,
      `  ${"Page:".padEnd(14)}${link.urls.page}`,
      ...platforms.flatMap((platform) => {
        const feed = link.urls.feeds[platform];
        return feed ? [`  ${`${PLATFORM_NAMES[platform]} feed:`.padEnd(14)}${feed}`] : [];
      }),
    ];
    if (app.private === false) {
      lines.push("", `${where.app} is public, so it doesn't need a link. Make it private with: apps visibility private`);
    }
    if (link.expiresAt) {
      lines.push("", "An app's feed URL needs a link that never expires: apps link create --label updates --expires never");
    }
    out.result(lines, { app: where.app, remote: where.remote, private: app.private ?? null, link });
    return;
  }
  if (action === "list" || action === "ls") {
    const links = await api.listLinks(where.app);
    out.result(
      links.length
        ? table([
          ["ID", "LABEL", "CREATED", "EXPIRES"],
          ...links.map((link) => [link.id, link.label, formatDate(link.createdAt), link.expired ? `expired ${formatDate(link.expiresAt!)}` : link.expiresAt ? formatDate(link.expiresAt) : "never"]),
        ])
        : [`No links for ${where.app}.`],
      { app: where.app, remote: where.remote, links },
    );
    return;
  }
  await api.revokeLink(where.app, rest[0]!);
  out.result(`Revoked link ${rest[0]}. Its URLs answer 404 now.`, { app: where.app, remote: where.remote, id: rest[0], revoked: true });
}

export async function visibilityCommand(
  deps: Deps,
  out: Out,
  positionals: string[],
  options: { dir: string; app?: string; remote?: string },
): Promise<void> {
  const [wanted, ...rest] = positionals;
  if (rest.length || (wanted !== undefined && wanted !== "public" && wanted !== "private")) {
    throw usage("Usage: apps visibility [public|private]");
  }
  const where = await target(deps, options);
  const api = await client(deps, where.remote, where.url);
  if (wanted === undefined) {
    const app = await api.getApp(where.app);
    if (app.private === undefined) {
      throw new CliError(`${where.remote} is from before private apps, so every app on it is public.`, EXIT.failure, "UNSUPPORTED");
    }
    const visibility = app.private ? "private" : "public";
    out.result(`${where.app} is ${visibility}.`, { app: where.app, remote: where.remote, visibility });
    return;
  }
  await requireAdmin(deps, api);
  const app = await api.updateApp(where.app, { private: wanted === "private" });
  if (app.private === undefined) {
    throw new CliError(`${where.remote} is from before private apps and ignored the change. Update its server first.`, EXIT.failure, "UNSUPPORTED");
  }
  const lines = wanted === "private"
    ? [
      `${where.app} is private. It's off ${where.url}/, and its page, downloads and feeds answer 404 without a link.`,
      "Installed copies whose feed URL has no key stop getting updates. Ship a build whose feed URL comes from:",
      "  apps link create --label updates --expires never",
      "and give people download links with apps link create.",
    ]
    : [`${where.app} is public again, and listed on ${where.url}/. Its links keep working.`];
  out.result(lines, { app: where.app, remote: where.remote, visibility: wanted });
}

export async function iconCommand(
  deps: Deps,
  out: Out,
  positionals: string[],
  options: { dir: string; app?: string; remote?: string; remove: boolean },
): Promise<void> {
  if (options.remove ? positionals.length !== 0 : positionals.length !== 1) {
    throw usage("Usage: apps icon <icon.png> | apps icon --remove");
  }
  const where = await target(deps, options);
  const api = await client(deps, where.remote, where.url);
  if (options.remove) {
    await requireAdmin(deps, api);
    await api.removeIcon(where.app);
    out.result(`Removed ${where.app}'s icon. Its page shows its initial again.`, { app: where.app, remote: where.remote, icon: null });
    return;
  }
  const png = await readIcon(options.dir, positionals[0]!);
  const app = await api.setIcon(where.app, png);
  out.result(`Set ${where.app}'s icon (${formatBytes(png.length)}). It shows on ${where.url}/${where.app}/`, {
    app: where.app,
    remote: where.remote,
    icon: app.icon ?? null,
    url: app.urls?.icon ?? null,
  });
}

export function feedVersion(updater: Updater, text: string): string | null {
  if (updater === "sparkle") {
    const element = /<sparkle:shortVersionString>\s*([^<\s]+)\s*<\/sparkle:shortVersionString>/.exec(text);
    if (element) return element[1]!;
    const attribute = /sparkle:shortVersionString="([^"]+)"/.exec(text);
    return attribute ? attribute[1]! : null;
  }
  const match = /^version:\s*['"]?([^'"\s]+)['"]?\s*$/m.exec(text);
  return match ? match[1]! : null;
}

export async function statusCommand(deps: Deps, out: Out, options: { dir: string; expect?: string; platform?: string; channel?: string }): Promise<number> {
  const file = await readAppFile(options.dir);
  const expected = options.expect ? normalizeVersion(options.expect) : undefined;
  if (options.channel !== undefined && !isChannel(options.channel)) {
    throw usage(`--channel must be stable or beta, not "${options.channel}".`);
  }
  // An expected beta can only be on the beta feed.
  const channel: Channel = options.channel ?? (expected ? channelOf(expected) : "stable");
  if (options.platform !== undefined && !isPlatform(options.platform)) {
    throw usage(`--platform must be mac, windows or ios, not "${options.platform}".`);
  }
  const platforms: Platform[] = options.platform ? [options.platform as Platform] : platformsOf(file);
  const api = await client(deps, file.remote.name, file.remote.url);
  const { releases, source } = await loadReleases(api, file.app);

  const lines = [`${file.app} on ${file.remote.name} (${file.remote.url}), ${file.updater}${channel === "beta" ? ", beta channel" : ""}`];
  const results = [];
  for (const platform of platforms) {
    const latest = latestLive(releases, platform, channel);
    const feedPath = `/${file.app}/${feedName(file.updater, platform, channel)}`;
    const feedText = await api.publicText(feedPath);
    const live = feedText === null ? null : platform === "ios" ? (JSON.parse(feedText) as Release).version : feedVersion(file.updater, feedText);
    const want = expected ?? latest?.version ?? null;
    const ok = want === null ? live === null : live === want;
    lines.push(
      `  ${PLATFORM_NAMES[platform]}`,
      `    Latest release: ${latest ? `${latest.version} (build ${latest.build}, ${formatDate(platformPublishedAt(latest, platform))})` : "none"}`,
      `    Live feed:      ${live ?? (feedText === null ? "not found" : "no release")}  ${api.url(feedPath)}`,
    );
    if (expected) lines.push(`    Expected:       ${expected}`);
    lines.push(ok ? "    ✓ The feed is up to date." : `    ✗ The feed should report ${want ?? "nothing"} but reports ${live ?? "nothing"}.`);
    results.push({ platform, latest: latest ?? null, feed: { url: api.url(feedPath), version: live }, ok });
  }
  const ok = results.every((result) => result.ok);
  out.result(lines, {
    app: file.app,
    remote: file.remote.name,
    updater: file.updater,
    channel,
    platforms: results,
    expected: expected ?? null,
    ok,
    source,
  });
  return ok ? EXIT.ok : EXIT.failure;
}

export function buildNumberCommand(out: Out, positionals: string[]): void {
  if (positionals.length !== 1) throw usage("Usage: apps build-number <version>");
  const version = normalizeVersion(positionals[0]!);
  const build = defaultBuild(version);
  out.result(String(build), { version, build });
}
