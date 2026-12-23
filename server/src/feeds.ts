import { escapeHtml, markdownToHtml } from './markdown.ts';
import type { AppRecord, Platform, Release, ReleaseFile, Role, Updater } from './store.ts';
import { channelOf } from './versions.ts';
import type { Channel } from './versions.ts';

export const PLATFORM_NAMES: Record<Platform, string> = { mac: 'macOS', windows: 'Windows', ios: 'iOS' };

/** Each updater's feed file names, and the platform and channel each one serves. */
export const FEEDS: Record<Updater, Record<string, { platform: Platform; channel: Channel }>> = {
  sparkle: {
    'appcast.xml': { platform: 'mac', channel: 'stable' },
    'appcast-windows.xml': { platform: 'windows', channel: 'stable' },
    'appcast-beta.xml': { platform: 'mac', channel: 'beta' },
    'appcast-windows-beta.xml': { platform: 'windows', channel: 'beta' },
  },
  // electron-updater names a channel's feed itself: <channel>-mac.yml and <channel>.yml.
  electron: {
    'latest-mac.yml': { platform: 'mac', channel: 'stable' },
    'latest.yml': { platform: 'windows', channel: 'stable' },
    'beta-mac.yml': { platform: 'mac', channel: 'beta' },
    'beta.yml': { platform: 'windows', channel: 'beta' },
  },
};

/** A platform's feed, or null for iOS: its apps read latest.json, and install through a manifest. */
export function feedName(updater: Updater, platform: Platform, channel: Channel = 'stable'): string | null {
  return Object.entries(FEEDS[updater]).find(([, feed]) => feed.platform === platform && feed.channel === channel)?.[0] ?? null;
}

/** The visitor's platform from their User-Agent, or null when it's none of them. Safari on an iPad says it's a Mac. */
export function detectPlatform(userAgent: string | undefined): Platform | null {
  if (!userAgent) return null;
  if (/iPhone|iPad|iPod/.test(userAgent)) return 'ios';
  if (userAgent.includes('Windows')) return 'windows';
  if (/Macintosh|Mac OS X|Darwin/.test(userAgent)) return 'mac';
  return null;
}

/**
 * What a channel offers: the releases that aren't withdrawn. The stable channel
 * leaves out betas. The beta channel has both, so it moves on to a stable
 * release that is newer than its last beta.
 */
export function liveReleases(releases: Release[], channel: Channel = 'stable'): Release[] {
  return releases.filter((release) => !release.withdrawn && (channel === 'beta' || channelOf(release.version) === 'stable'));
}

export function hasPlatform(release: Release, platform: Platform): boolean {
  return release.files.some((file) => file.platform === platform);
}

/** A platform's live releases on a channel: those with files for it, newest first. */
export function platformReleases(releases: Release[], platform: Platform, channel: Channel = 'stable'): Release[] {
  return liveReleases(releases, channel).filter((release) => hasPlatform(release, platform));
}

export function fileWithRole(release: Release, platform: Platform, role: Role): ReleaseFile | undefined {
  return release.files.find((file) => file.platform === platform && file.role === role);
}

const DOWNLOAD_ROLES: Record<Platform, Role> = { mac: 'dmg', windows: 'installer', ios: 'ipa' };

/** The file people download on a platform: the DMG on macOS, the installer on Windows, the .ipa on iOS. */
export function downloadFile(release: Release, platform: Platform): ReleaseFile | undefined {
  return fileWithRole(release, platform, DOWNLOAD_ROLES[platform]);
}

/** A release's notes as a platform shows them: its own when it has them, else the release's. */
export function platformNotes(release: Release, platform: Platform): string {
  return release.platforms[platform]?.notes ?? release.notes;
}

/** When a platform of a release was published. */
export function platformDate(release: Release, platform: Platform): string {
  return release.platforms[platform]?.publishedAt ?? release.publishedAt;
}

/** Path of a release file relative to the app's root, such as releases/1.2.3/App.dmg. */
export function releasePath(release: Release, file: ReleaseFile): string {
  return `releases/${release.version}/${encodeURIComponent(file.name)}`;
}

/** The name an iOS release's install manifest is served under, next to its files. */
export const MANIFEST = 'manifest.plist';

/**
 * The link that installs an iOS release when it's tapped on an iPhone or iPad.
 * iOS fetches the manifest by itself, so its URL is absolute and carries the link key.
 */
export function installUrl(app: AppRecord, release: Release, publicUrl: string, query = ''): string {
  const manifest = withQuery(`${publicUrl}/${app.name}/releases/${release.version}/${MANIFEST}`, query);
  return `itms-services://?action=download-manifest&url=${encodeURIComponent(manifest)}`;
}

/** The manifest iOS reads to install a release, or null when the release has no iOS files. */
export function installManifest(app: AppRecord, release: Release, publicUrl: string, iconUrl: string | null, query = ''): string | null {
  const file = downloadFile(release, 'ios');
  const bundle = release.platforms.ios?.bundleIdentifier;
  if (!file || !bundle) return null;
  const asset = (kind: string, url: string) => [
    '        <dict>',
    `          <key>kind</key><string>${kind}</string>`,
    `          <key>url</key><string>${escapeHtml(url)}</string>`,
    '        </dict>',
  ];
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    '<dict>',
    '  <key>items</key>',
    '  <array>',
    '    <dict>',
    '      <key>assets</key>',
    '      <array>',
    ...asset('software-package', withQuery(`${publicUrl}/${app.name}/${releasePath(release, file)}`, query)),
    ...(iconUrl ? [...asset('display-image', iconUrl), ...asset('full-size-image', iconUrl)] : []),
    '      </array>',
    '      <key>metadata</key>',
    '      <dict>',
    `        <key>bundle-identifier</key><string>${escapeHtml(bundle)}</string>`,
    `        <key>bundle-version</key><string>${escapeHtml(release.version)}</string>`,
    '        <key>kind</key><string>software</string>',
    `        <key>title</key><string>${escapeHtml(app.title)}</string>`,
    '      </dict>',
    '    </dict>',
    '  </array>',
    '</dict>',
    '</plist>',
    '',
  ].join('\n');
}

/**
 * Adds a query, such as a private app's key=…, to a URL that may already have one.
 * Private apps pass their link key on in every URL they give out this way.
 */
export function withQuery(url: string, query: string): string {
  if (!query) return url;
  return `${url}${url.includes('?') ? '&' : '?'}${query}`;
}

function cdata(text: string): string {
  return `<![CDATA[${text.replaceAll(']]>', ']]]]><![CDATA[>')}]]>`;
}

/** How many releases an appcast lists per platform. Sparkle only needs the newest one it can install. */
export const APPCAST_LIMIT = 10;

/**
 * A Sparkle appcast with a channel's newest APPCAST_LIMIT live releases for one platform, newest first:
 * appcast.xml for Sparkle on macOS, appcast-windows.xml for WinSparkle, and their -beta forms.
 * WinSparkle compares sparkle:version with the app's own version, so it gets the version, not the build.
 */
export function sparkleAppcast(app: AppRecord, releases: Release[], publicUrl: string, platform: Platform = 'mac', channel: Channel = 'stable', query = ''): string {
  const base = `${publicUrl}/${app.name}/`;
  const items = platformReleases(releases, platform, channel).slice(0, APPCAST_LIMIT).map((release) => {
    const file = downloadFile(release, platform);
    if (!file) return '';
    const info = release.platforms[platform];
    const lines = [
      '    <item>',
      `      <title>${escapeHtml(release.version)}</title>`,
      `      <pubDate>${new Date(platformDate(release, platform)).toUTCString()}</pubDate>`,
      `      <sparkle:version>${platform === 'mac' ? release.build : escapeHtml(release.version)}</sparkle:version>`,
      `      <sparkle:shortVersionString>${escapeHtml(release.version)}</sparkle:shortVersionString>`,
    ];
    if (info?.minimumSystemVersion) {
      lines.push(`      <sparkle:minimumSystemVersion>${escapeHtml(info.minimumSystemVersion)}</sparkle:minimumSystemVersion>`);
    }
    const notes = platformNotes(release, platform);
    if (notes.trim()) {
      lines.push(`      <description>${cdata(markdownToHtml(notes))}</description>`);
    }
    const os = platform === 'windows' ? ' sparkle:os="windows"' : '';
    lines.push(
      `      <enclosure url="${escapeHtml(withQuery(base + releasePath(release, file), query))}" length="${file.size}" type="application/octet-stream"${os} sparkle:edSignature="${escapeHtml(file.edSignature ?? '')}"/>`,
      '    </item>',
    );
    return lines.join('\n');
  });

  return [
    '<?xml version="1.0" encoding="utf-8"?>',
    '<rss version="2.0" xmlns:sparkle="http://www.andymatuschak.org/xml-namespaces/sparkle" xmlns:dc="http://purl.org/dc/elements/1.1/">',
    '  <channel>',
    `    <title>${escapeHtml(app.title)}</title>`,
    `    <link>${escapeHtml(withQuery(base, query))}</link>`,
    `    <description>${escapeHtml(`Updates for ${app.title}`)}</description>`,
    '    <language>en</language>',
    ...items.filter(Boolean),
    '  </channel>',
    '</rss>',
    '',
  ].join('\n');
}

/**
 * electron-updater's feed for a platform's latest release on a channel:
 * latest-mac.yml or beta-mac.yml (the zip), latest.yml or beta.yml (the NSIS
 * installer). Null when there is none. URLs are relative to /<app>/, where the
 * feed is served, and carry `query` when given. Strings are JSON-quoted, which is valid YAML.
 */
export function electronLatest(releases: Release[], platform: Platform = 'mac', channel: Channel = 'stable', query = ''): string | null {
  const release = platformReleases(releases, platform, channel)[0];
  if (!release) return null;
  const update = fileWithRole(release, platform, platform === 'mac' ? 'zip' : 'installer');
  if (!update) return null;
  const blockmap = fileWithRole(release, platform, 'blockmap');
  const info = release.platforms[platform];
  const q = (value: string) => JSON.stringify(value);
  const url = withQuery(releasePath(release, update), query);
  const lines = [
    `version: ${q(release.version)}`,
    'files:',
    `  - url: ${q(url)}`,
    `    sha512: ${q(update.sha512)}`,
    `    size: ${update.size}`,
  ];
  if (blockmap) lines.push(`    blockMapSize: ${blockmap.size}`);
  lines.push(
    `path: ${q(url)}`,
    `sha512: ${q(update.sha512)}`,
    `releaseDate: ${q(platformDate(release, platform))}`,
  );
  if (info?.minimumSystemVersion) lines.push(`minimumSystemVersion: ${q(info.minimumSystemVersion)}`);
  const notes = platformNotes(release, platform);
  if (notes.trim()) lines.push(`releaseNotes: ${q(notes)}`);
  return `${lines.join('\n')}\n`;
}
