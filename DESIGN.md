# app-hosting: design and contracts

One standard way to build, sign and ship auto-updating desktop apps for macOS and
Windows, and their iPhone and iPad versions. The server, CLI, workflows and skill in this repo all follow this file. If
you change a contract here, change every part that uses it.

## Pieces

- `server/`: the update host. One copy runs per **remote**:
  - `moulik` at `https://apps.moulik.dev`, on hp
  - `proletic` at `https://apps.proletic.co`, on rs
  It serves update feeds, downloads and a download page, and takes authenticated
  uploads. Node 24, no runtime dependencies, TypeScript run directly by Node
  (erasable syntax only: no enums, no parameter properties, `.ts` import suffixes).
- `cli/`: the `apps` command. It knows several remotes, like git, and is logged in to
  each one separately. Node ≥ 22, compiled with `tsc` to `dist/`.
- `actions/release-mac`, `actions/release-windows` and `actions/release-ios`: composite actions with the release
  steps for one platform, run on a release tag. Apps owned by other accounts call them
  from their own jobs. `.github/workflows/release-mac.yml`, `release-windows.yml` and
  `release-ios.yml` are reusable workflows that wrap them for apps under `Moulik-Budhiraja`. They use `scripts/common/`
  (`read-config.mjs` and its `read-config.sh` wrapper, `check-tag.sh`, `published.sh`,
  `check-feed.sh`, `build-env.mjs`, `with-build-secrets.mjs`),
  `scripts/mac/*.sh`, `scripts/windows/*.ps1` and `scripts/ios/`.
- `skills/mac-app-release/SKILL.md`: tells agents to use all of the above instead of
  building release setups by hand. It covers Windows and iOS too, despite the name.

## Words

- **remote**: one server, such as `moulik` or `proletic`.
- **app**: a name unique on its remote, matching `^[a-z0-9][a-z0-9-]{1,39}$`. Each app
  lives on exactly one remote. Reserved names: `api`, `healthz`, `assets`, `download`.
- **platform**: `mac`, `windows` or `ios`. An app ships for one or more of them. `ios`
  covers iPhone and iPad.
- **updater**: the app's update framework family, the same on macOS and Windows. iOS has
  none: an iOS app reads `latest.json` and offers its `installUrl` itself.
  - `sparkle`: native apps. Sparkle on macOS, WinSparkle on Windows. Both read a
    Sparkle appcast and check Ed25519 (`sparkle:edSignature`) signatures, so one key
    pair serves both platforms.
  - `electron`: electron-updater on both platforms.
- **version**: `X.Y.Z`, three numeric parts, or `X.Y.Z-beta.N` for a beta, with N from 1
  to 99. A version's betas come before it: 1.2.3-beta.1, 1.2.3-beta.2, then 1.2.3. No
  other suffix is a version. **build**: an integer that rises with the version. The
  default is `X*100000000 + Y*100000 + Z*100` (1.2.3 is 100200300), the same scheme
  hobola uses. A beta takes one of the 99 builds below its version's: 1.2.3-beta.4 is
  100200204, above 1.2.2 and below 1.2.3. Sparkle on macOS compares builds. WinSparkle
  and electron-updater compare versions.
- **channel**: `stable` or `beta`. It comes from the version and is stored nowhere:
  `X.Y.Z-beta.N` is a beta release, and every other release is stable. The stable
  channel offers stable releases only. The beta channel offers every release, so an
  install on it moves to a stable release that is newer than its last beta. Each
  channel has its own feeds, and an install picks its channel by the feed it reads.
- **release**: one version of an app. It holds files for one or more platforms. Each
  platform is published on its own, so 1.2.3 can ship for macOS first and gain its
  Windows files later. Once a platform's files are published they never change.
- **private app**: an app that only people with a link can see. It's left off the app
  list, and its public routes answer 404 to anyone without a link key or a token.
- **link**: a key that opens one private app: its page, downloads, feeds and JSON
  routes. A link has a label and either an expiry or none. The admin makes, lists and
  revokes links. The server keeps only a hash of each key, so a link's URLs are shown
  once, when it's made.

## `apps.json` (committed at the app repo root)

```json
{
  "app": "screen-draw",
  "remote": { "name": "moulik", "url": "https://apps.moulik.dev" },
  "updater": "sparkle",
  "tagPrefix": "v",
  "builds": {
    "mac": {
      "kind": "native",
      "command": "./scripts/build.sh",
      "app": "build/ScreenDraw.app",
      "entitlements": null,
      "dmgName": "ScreenDraw"
    },
    "windows": {
      "kind": "native",
      "command": "./scripts/build.ps1",
      "installer": "build/ScreenDraw-Setup-{version}.exe",
      "minimumSystemVersion": "10.0",
      "icon": "assets/icon.png"
    }
  }
}
```

- `builds` needs at least one of `mac`, `windows` and `ios`. The older form, a top-level
  `build` object, still reads as `builds.mac`. A file can't have both `build` and
  `builds`. Tools that write `apps.json` write `builds`.
- `tagPrefix` defaults to `"v"`. A monorepo can use `"app/v"`, in which case the tag
  `app/v1.2.3` releases 1.2.3. It can also be a list, such as `["v", "win-v"]`: a tag
  matching any of them releases, and the longest prefix the tag starts with gives the
  version, so `win-v0.7.27` and `v0.7.27` both release 0.7.27. A plain string works as
  before. Which platforms a tag releases is up to `release.yml`: `apps init` triggers
  every job on every prefix, and an app that wants `win-v*` to release Windows only
  splits its jobs into workflows with their own `tags:`, such as `release-mac.yml` on
  `v*` and `release-windows.yml` on `v*` and `win-v*`. Both platforms built from the
  same `v` tag share the version and build number, so they join one release. A beta's
  tag is the same prefix with the beta version, such as `v1.2.3-beta.1`.
- `releaseBranches` (optional): branches besides `main` that a release tag may be on,
  as a name or a list, such as `["release/*"]`. Each is a branch name, or a folder of
  them ending in `/*`. Without it every tag has to be on `main`. An app that sets it
  should protect those branches the way it protects `main`, because a tag on one of
  them releases to everyone.
- A `native` build must use `sparkle`, and an `electron` build must use `electron`, on
  macOS and Windows. An `ios` build goes with either.
- Paths stay inside the repo: no leading `/` or `~`, and no `..`. Artifact paths can use
  `{version}`.

### `builds.mac`

- `kind: "native"`: the workflow runs `command` with `VERSION` and `BUILD` set. The
  command must leave an **unsigned or ad-hoc signed** `.app` at `app`. The workflow
  then signs it (nested code inside-out, hardened runtime, timestamp, optional
  `entitlements` on the outer app), notarizes and staples it, wraps it in
  `<dmgName>-<version>.dmg` with an /Applications link, signs, notarizes and staples the
  DMG, and publishes.
- `kind: "electron"`: the workflow runs `command` with `VERSION`, `BUILD` and
  electron-builder's signing variables (`CSC_KEYCHAIN`, `CSC_NAME`, `APPLE_API_KEY`,
  `APPLE_API_KEY_ID`, `APPLE_API_ISSUER`) set. The command must sign and notarize the
  app itself (electron-builder `mac.notarize: true`) and leave the files at `dmg`, `zip`
  and optionally `blockmap`. The workflow notarizes and staples the DMG if it isn't
  stapled yet, verifies everything, and publishes.

### `builds.windows`

Windows builds run in PowerShell 7 (`pwsh`). The command gets `VERSION` and `BUILD`,
plus the Artifact Signing settings: `AZURE_TENANT_ID`, `AZURE_CLIENT_ID`,
`AZURE_CLIENT_SECRET`, `AZURE_SIGNING_ENDPOINT`, `AZURE_SIGNING_ACCOUNT`,
`AZURE_SIGNING_PROFILE` and `AZURE_SIGNING_PUBLISHER`. `APPS_SIGN_SCRIPT` is the path
of `scripts/windows/sign.ps1`, which signs the files it's given with Artifact Signing
(`pwsh -File $env:APPS_SIGN_SCRIPT a.exe b.dll`).

- `kind: "native"`: the command builds the app and its installer, and leaves the
  installer (`.exe` or `.msi`) at `installer`. It should sign the app's own `.exe` and
  `.dll` files with `APPS_SIGN_SCRIPT` before packaging them. The workflow signs the
  installer if it isn't validly signed yet, verifies it, and publishes. The app reads
  `<remote>/<app>/appcast-windows.xml` with WinSparkle, and must report its version as
  `X.Y.Z`, through its `FileVersion` resource or `win_sparkle_set_app_details`.
- `kind: "electron"`: the command runs electron-builder with an NSIS target and
  `win.azureSignOptions` built from the `AZURE_SIGNING_*` variables, so electron-builder
  signs the app, the installer and the uninstaller. It leaves the installer at
  `installer` and optionally its blockmap at `blockmap`, named `<installer name>.blockmap`.
  The workflow verifies and publishes. An unsigned installer fails the release rather
  than being signed afterwards, which would leave the app inside it unsigned and break
  the blockmap.

Electron builds on either platform, with electron-builder 26 (seen on the Windows pool):
- `-c.extraMetadata.version=...` is read as a config path. Commands set the version with
  `npm version <version> --no-git-tag-version --allow-same-version` before building, or
  with `--config.extraMetadata.version=...`.
- `electron-builder.config.js` isn't loaded on its own. Commands pass it with
  `--config electron-builder.config.js`. Without it the build is unsigned and uses the
  default artifact name, so the release fails at the signature check or the
  `installer`/`dmg` path.
- `minimumSystemVersion` (optional): the oldest Windows version the app runs on, such
  as `"10.0"` or `"10.0.17763"`. Feeds and the download page pass it on.
- `icon` (optional): a PNG for the download page, at most 1 MiB and 16-2048 pixels a
  side. Mac releases take the icon from the built app, so a Windows icon is only
  needed for Windows-only apps.

### `builds.ios`

```json
"ios": {
  "kind": "native",
  "command": "./scripts/build-ios.sh",
  "archive": "build/ScreenDraw-iOS.xcarchive",
  "ipaName": "ScreenDraw"
}
```

- `kind` is always `"native"`, whichever updater the app has.
- The workflow runs `command` with `VERSION` and `BUILD` set. The command must leave an
  **unsigned** `.xcarchive` for iOS devices at `archive`
  (`xcodebuild archive -destination 'generic/platform=iOS' CODE_SIGNING_ALLOWED=NO`).
  The workflow puts the ad hoc profile in the app, signs it, packs
  `<ipaName>-<version>.ipa` and publishes that.
- `ipaName` defaults to the archive's name.
- `entitlements` (optional): the app's `.entitlements` file, for apps with capabilities
  such as push or iCloud. The workflow fills in `$(AppIdentifierPrefix)` and
  `$(CFBundleIdentifier)`, and fails if the profile doesn't allow something in it.
- `icon` (optional): a PNG for the download page, as on Windows. Only iOS-only apps need it.
- Extensions (`.appex`) are signed with a profile each, from `IOS_EXTENSION_PROFILES_BASE64`.
  They get no entitlements beyond their identity.

## Server

Environment:
- `APPS_PUBLIC_URL`: for example `https://apps.moulik.dev`, with no trailing slash.
- `APPS_REMOTE_NAME`: for example `moulik`. Used in the app list's page title and `/healthz`.
- `APPS_ADMIN_TOKEN`: the admin bearer token, 32+ characters.
- `APPS_DATA_DIR`: default `/data`.
- `APPS_PORT`: default `3000`.
- `APPS_HOST_ALIASES`: optional, for example `notes.proletic.co=hobola,agent.proletic.co=proactive-agent`.
  A request whose Host is an alias is served as if its path were under `/<app>`, so
  `notes.proletic.co/appcast.xml` is `/hobola/appcast.xml`. API routes keep working.

Data layout (`APPS_DATA_DIR`):
```
apps/<app>/app.json                    {name,title,updater,sparklePublicKey?,icon?,private?,createdAt}
apps/<app>/icon.png                    the app's icon, when it has one; icon in app.json is {sha256,size,updatedAt}
apps/<app>/releases/<version>/<files>  a platform's files never change once committed
apps/<app>/releases/<version>/release.json   written last, by rename
tokens.json                            [{id,hash,app,label,createdAt}] publish tokens (sha256 of token)
links.json                             [{id,hash,app,label,createdAt,expiresAt}] private apps' links (sha256 of key; expiresAt null for never)
uploads/<uploadId>/                    staging, removed after commit or 6h
```
Feeds are built in memory from the `release.json` files, so there's no feed file that
could go stale. Writes to one app go through a per-app lock. Every JSON write goes to a
temporary file followed by a rename.

`release.json`:
```json
{ "version": "1.2.3", "build": 100200300, "notes": "markdown", "publishedAt": "ISO",
  "withdrawn": false,
  "platforms": {
    "mac": { "publishedAt": "ISO", "minimumSystemVersion": "13.0" },
    "windows": { "publishedAt": "ISO", "minimumSystemVersion": "10.0", "notes": "markdown" }
  },
  "files": [
    { "name": "ScreenDraw-1.2.3.dmg", "platform": "mac", "role": "dmg", "size": 1,
      "sha256": "hex", "sha512": "base64", "edSignature": "base64 (sparkle only)" },
    { "name": "ScreenDraw-Setup-1.2.3.exe", "platform": "windows", "role": "installer", "size": 1,
      "sha256": "hex", "sha512": "base64", "edSignature": "base64 (sparkle only)" }
  ] }
```
- `publishedAt` at the top is when the first platform was published. Each entry in
  `platforms` has its own `publishedAt`, and its `minimumSystemVersion` when one was given.
- `notes` at the top are the notes of the first platform published. A platform that
  joins the release with other notes keeps them as `platforms.<platform>.notes`. A
  platform's feeds and download page show its own notes when it has them, else the
  release's, so an app can say different things on each platform.
- `edSignature` sits on the file that the updater downloads: the DMG on macOS and the
  installer on Windows. Only `sparkle` apps have it, and never on an `.ipa`, which iOS
  checks by Apple's own signature.
- `platforms.ios` also has `bundleIdentifier`, which the install manifest names.
- Older `release.json` files have no `platforms`, no `platform` on files, and keep
  `minimumSystemVersion` and `edSignature` at the top. The server reads them as a
  macOS-only release: files are `mac`, `platforms.mac` takes the top-level
  `publishedAt` and `minimumSystemVersion`, and the top-level `edSignature` belongs to
  the DMG. It writes the new form whenever it saves a release.

File roles, per updater and platform. Each platform of a release has exactly these:

| Updater | Platform | Files |
| --- | --- | --- |
| `sparkle` | `mac` | one `dmg`, which is also the update archive |
| `sparkle` | `windows` | one `installer` (`.exe` or `.msi`), which is also the update |
| `electron` | `mac` | one `dmg`; one `zip`, the update archive; optionally a `blockmap` named `<zip name>.blockmap` |
| `electron` | `windows` | one `installer` (`.exe`, NSIS), which is also the update; optionally a `blockmap` named `<installer name>.blockmap` |
| either | `ios` | one `ipa` |

A platform's **live releases** on a channel are the non-withdrawn releases with files
for that platform that the channel offers, newest first. Its **latest release** is the
first of them. Feeds, downloads and the download page work per platform from these.
Everything below means the stable channel unless it names the beta one, so an app with
no betas works as it did before channels.

### Public routes

Everything outside `/api` is public and read-only. These are all of it:

| Route | What |
| --- | --- |
| `GET /healthz` | `{"ok":true,"remote":"moulik"}` |
| `GET /` | HTML list of apps: icon, title, newest live version on any platform |
| `GET /<app>/` | HTML download page for one platform, see below |
| `GET /<app>/app.json` | the app's public metadata, see below |
| `GET /<app>/latest.json` | `{"mac": <release> \| null, "windows": <release> \| null, "ios": <release> \| null}`: each platform's latest release |
| `GET /<app>/latest.json?platform=mac\|windows\|ios` | that platform's latest release; 404 if it has none, 400 for another platform |
| `?channel=beta` on `latest.json`, `releases.json`, `download` and `download/<platform>` | the same for the beta channel. `?channel=stable` is the default, and any other value answers 400 |
| `GET /<app>/releases.json` | one page of live releases, newest first: `{"releases": [...], "next": <url> \| null}`, see below |
| `GET /<app>/releases/<version>.json` | one live release, stable or beta; 404 if it doesn't exist or is withdrawn |
| `GET /<app>/releases/<version>/<file>` | artifact, with `Content-Length`, `ETag` and Range support |
| `GET /<app>/releases/<version>/manifest.plist` | the manifest iOS reads to install a live release, with its bundle ID and build number; 404 if it has no iOS files. Built when asked for, so it isn't among the release's files |
| `GET /<app>/icon.png` | the app's icon. Pages link to `icon.png?v=<first 12 hex of its sha256>`, which is cached for good; without a matching `v` it's `no-cache` |
| `GET /<app>/download` | the visitor's platform's download, nearly always a 302, see below |
| `GET /<app>/download/mac` | 302 to the latest macOS DMG |
| `GET /<app>/download/windows` | 302 to the latest Windows installer |
| `GET /<app>/download/ios` | 302 to the latest `.ipa` |
| `GET /<app>/appcast.xml` | Sparkle feed for macOS (sparkle apps only): the newest 10 live releases |
| `GET /<app>/appcast-windows.xml` | WinSparkle feed for Windows (sparkle apps only): the newest 10 live releases |
| `GET /<app>/latest-mac.yml` | electron-updater feed for macOS (electron apps only) |
| `GET /<app>/latest.yml` | electron-updater feed for Windows (electron apps only) |
| `GET /<app>/appcast-beta.xml`, `appcast-windows-beta.xml` | the beta channel's Sparkle and WinSparkle feeds (sparkle apps only) |
| `GET /<app>/beta-mac.yml`, `beta.yml` | the beta channel's electron-updater feeds (electron apps only) |

Every route takes `HEAD` too. Withdrawn releases leave the feeds, the JSON routes, the
download pages and the download routes, but their files still serve. Unknown app or path
returns 404, and so does a download route or feed with nothing to offer. Errors are
`{"error":{"code","message"}}`. The JSON routes send `Cache-Control: no-cache`.

**CORS.** Any website may read the public routes. `GET` and `HEAD` responses on them,
errors and redirects included, carry `Access-Control-Allow-Origin: *` and
`Access-Control-Expose-Headers: Link, ETag, Content-Range, Accept-Ranges`. `OPTIONS` on
a public path answers 204 with `Access-Control-Allow-Methods: GET, HEAD, OPTIONS`,
echoes `Access-Control-Request-Headers` as `Access-Control-Allow-Headers`, and never
allows credentials. `POST`, `PUT`, `PATCH` and `DELETE` on a public path answer 405
without CORS headers, whatever token comes with them. `/api` has no CORS at all: every
request there, `OPTIONS` included, needs a token and gets 401 without one, so a browser
on another site can't call it.

**Private apps.** A private app is missing from `GET /`, and every route under
`/<app>/` (and its alias host) answers the same 404 as an app that doesn't exist,
unless the request carries one of these:
- `?key=<link key>`, a link of this app that hasn't expired. The app then passes the
  key on in every URL it gives out, so a link's page, feeds and JSON lead to files that
  open with the same key: the page's links and icon, the `download` redirects, the
  `/<app>` → `/<app>/` redirect, Sparkle enclosures, the relative URLs in
  electron-updater feeds, the `url`s in the JSON routes, `releases.json`'s `next`, and the
  iOS install link, its manifest and the URLs in that.
  electron-updater also keeps its base URL's query on everything it asks for.
- `Authorization: Bearer <token>`, where the token is the admin token, a publish token
  for this app, or a link key of this app. URLs then carry no key, since the client
  sends the header again. The release jobs read a private app's routes this way, with
  `APPS_TOKEN`.

A key whose link expired answers 403 `link_expired`, so the person holding it knows to
ask for a new one. A revoked link's key is unknown, so it gets 404. A private app's
responses send `X-Robots-Tag: noindex, nofollow`. Its files and versioned icon are
`Cache-Control: private, max-age=31536000, immutable`, and its 301 is `private`, so a
shared cache in front of the server never hands them to someone without a key.

A build of a private app finds its updates through a feed URL with a link that never
expires (`apps create --private` makes one, labelled `updates`). Anyone with the build
can read that key. Revoking the link stops updates for every copy that uses it, so
rotate it by shipping a build with a new link before revoking the old one. Making a
public app private breaks updates for installed copies whose feed URL has no key.

**The visitor's platform** comes from the User-Agent: `Windows` means `windows`, and
`iPhone`, `iPad` or `iPod` means `ios`, and any other `Macintosh`, `Mac OS X` or
`Darwin` means `mac`. Safari on an iPad says it's a Mac, see "Download page". `/download`
sends an iPhone to the page (`./?platform=ios`), since a downloaded `.ipa` can't be
installed there. When the app has an iOS release too, a browser that says `Macintosh` gets a
small page that starts the Mac download, or moves an iPad to the iOS page. It sends any
other known platform to its download, or to the download page (`./`) if the app has no release for it. Any other
User-Agent (curl, Linux, bots) gets macOS when the app has a macOS release, and Windows
otherwise, so `curl -L .../download` keeps returning the DMG. Responses that depend on
the User-Agent send `Vary: User-Agent` and `Cache-Control: no-cache`.

**A release** in `latest.json`, `releases.json` and `releases/<version>.json` has
`version`, `channel`, `build`, `publishedAt`, `notes`, `platforms`, and `files` (`name`,
`platform`, `role`, `size`, `url`). It also keeps a top-level `minimumSystemVersion`,
the macOS one or null, for older readers. It lists the files of every platform, also in
`latest.json?platform=`. A release with iOS files also has `installUrl`, the
`itms-services://` link that installs it when it's opened on an iPhone or iPad.

**`releases.json` pages.** `?limit=N` sets the page size, 1 to 100, default 20.
`?before=<version>` starts the page after that version, which need not exist. `next`
is the absolute URL of the following page, or null on the last one, and the same URL
comes as `Link: <url>; rel="next"`. It keeps `channel=beta` when the page was asked for
with it. Follow `next` until it's null to read every
release. Bad `limit` or `before` values answer 400. Before paging (until November 2026)
the body was a plain array of every live release; `apps releases` and `published.sh`
still read that form from an older server.

**`app.json`:** `name`, `title`, `updater`, `platforms` (those with a live release),
`icon` (the versioned `icon.png` URL, or null), and `urls`: `page`, `download`,
`downloads` and `feeds` keyed by platform (only platforms with a live release, and no
`ios` in `feeds`),
`latest` and `releases`. It leaves out what only the admin API shows, such as the
Sparkle public key and publish tokens. It describes the stable channel: a platform
with only betas isn't listed, and `feeds` are the stable feeds.

### Download page

Pages follow the Paper file "app-hosting — Download pages redesign": one column, the
system font, light and dark from `prefers-color-scheme`, and a narrow layout under 600px.
An app without an icon gets a tile with its initial. Their CSP allows inline styles and
images from the same origin only, plus one inline script by its hash where a page needs one (see iOS below).

`/<app>/` shows one platform: `?platform=mac`, `windows` or `ios` when given and the
app has a live release for it, otherwise the visitor's platform when the app has one,
otherwise macOS, otherwise Windows, otherwise iOS. It shows that platform's latest release: version and
date, a "Download for Mac" or "Download for Windows" button linking to
`download/<platform>`, the file size and minimum system ("macOS 13 or later",
"Windows 10 or later"), the release notes, and earlier versions from that platform's
live releases. When the app also has releases for another platform, a link under the
button ("Also for Windows", "Also for Mac", "Also for iPhone and iPad") goes to
`?platform=<other>`.

On iOS the button says "Install" and opens the release's `installUrl`. Only an iPhone or
iPad can open that, so other visitors see "Open this page on your iPhone or iPad". The
page also says "Registered devices only", because an ad hoc build installs only on the
devices in its profile. Safari on an iPad sends a Mac's User-Agent, so a one-line script
checks for a touch screen: it moves an iPad from the Mac or Windows page to the iOS
one, and shows the button there. A page opened with its own `?platform=` stays put.

The pages and the app list never show a beta. People who should run one get its link:
`download/<platform>?channel=beta`, or the file's own URL. iOS installs only from a page,
so there the link is `?platform=ios&channel=beta`, and that page shows the beta channel.
`download?channel=beta` sends an iPhone to it.

### Feeds

Sparkle item (`appcast.xml`, one per live macOS release, newest 10 only; Sparkle only
needs the newest one it can install):
```xml
<item>
  <title>1.2.3</title>
  <pubDate>RFC 822 of platforms.mac.publishedAt</pubDate>
  <sparkle:version>100200300</sparkle:version>
  <sparkle:shortVersionString>1.2.3</sparkle:shortVersionString>
  <sparkle:minimumSystemVersion>13.0</sparkle:minimumSystemVersion>
  <description><![CDATA[notes as simple, escaped HTML]]></description>
  <enclosure url="<public>/<app>/releases/1.2.3/<dmg>" length="N" type="application/octet-stream" sparkle:edSignature="..."/>
</item>
```
WinSparkle item (`appcast-windows.xml`, one per live Windows release, newest 10 only). WinSparkle
compares `sparkle:version` with the app's own version, so it carries the version, not
the build:
```xml
<item>
  <title>1.2.3</title>
  <pubDate>RFC 822 of platforms.windows.publishedAt</pubDate>
  <sparkle:version>1.2.3</sparkle:version>
  <sparkle:shortVersionString>1.2.3</sparkle:shortVersionString>
  <sparkle:minimumSystemVersion>10.0</sparkle:minimumSystemVersion>
  <description><![CDATA[notes as simple, escaped HTML]]></description>
  <enclosure url="<public>/<app>/releases/1.2.3/<installer>" length="N" type="application/octet-stream" sparkle:os="windows" sparkle:edSignature="..."/>
</item>
```
`latest-mac.yml` (only the latest macOS release, URLs relative to `/<app>/`). Strings
are JSON-quoted, which is valid YAML:
```yaml
version: "1.2.3"
files:
  - url: "releases/1.2.3/App-1.2.3-mac.zip"
    sha512: "<base64>"
    size: N
    blockMapSize: N        # only when a blockmap was uploaded
path: "releases/1.2.3/App-1.2.3-mac.zip"
sha512: "<base64>"
releaseDate: "ISO of platforms.mac.publishedAt"
minimumSystemVersion: "13.0"   # only when given
releaseNotes: "..."            # only when there are notes
```
`latest.yml` is the same for the latest Windows release, with the installer in place of
the zip and `platforms.windows` for the date and minimum system.

**Beta feeds** have the same form and hold the beta channel's releases:
`appcast-beta.xml` and `appcast-windows-beta.xml` list its newest 10, and `beta-mac.yml`
and `beta.yml` give its latest. `beta-mac.yml` and `beta.yml` are the names
electron-updater asks for when its channel is `beta`, which electron-builder sets by
itself in a build whose version is `X.Y.Z-beta.N`. A Sparkle app reads the beta feed
by setting it as its feed URL. WinSparkle gets the whole version, so a beta build of a
native Windows app must report its version as `X.Y.Z-beta.N`.

### API (JSON, `Authorization: Bearer <token>`)

Two kinds of token: the **admin** token (env), which can do everything, and **publish**
tokens, which are tied to one app and can only call `whoami`, `GET /api/apps/<app>`,
`PUT /api/apps/<app>/icon` and the upload routes for that app. Compare tokens in constant time. Errors look like
`{"error":{"code":"...","message":"..."}}` with a proper status code.

| Route | Who | What |
| --- | --- | --- |
| `GET /api/whoami` | any | `{"remote":"moulik","scope":"admin"}` or `{"remote":..,"scope":"publish","app":"x"}` |
| `GET /api/apps` | admin | `[{app summary, latest}]` |
| `POST /api/apps` | admin | `{name,title,updater,sparklePublicKey?,private?}` → 201 app. 409 if it exists. `sparklePublicKey` (base64 of 32 raw bytes) is required for sparkle. `private` defaults to false |
| `GET /api/apps/<app>` | admin, publish(app) | `{...app, urls, releases: [...]}`, newest first, withdrawn included |
| `PATCH /api/apps/<app>` | admin | `{title?,sparklePublicKey?,private?}` |
| `PUT /api/apps/<app>/icon` | admin, publish(app) | raw PNG body, at most 1 MiB and 16-2048 pixels a side → 200 app. Replaces the icon |
| `DELETE /api/apps/<app>/icon` | admin | → 200 app |
| `POST /api/apps/<app>/tokens` | admin | `{label}` → 201 `{id,token}`, with the token shown only this once |
| `GET /api/apps/<app>/tokens` | admin | `[{id,label,createdAt}]` |
| `DELETE /api/apps/<app>/tokens/<id>` | admin | 204 |
| `POST /api/apps/<app>/links` | admin | `{label?, expiresAt?}` → 201 `{id,label,createdAt,expiresAt,expired,key,urls}`, with the key shown only this once. `expiresAt` is an ISO time in the next 3660 days, or null (the default) for a link that never expires. `urls` has `page`, `download`, and `downloads`, `feeds` and `betaFeeds` keyed by platform, each with `?key=` |
| `GET /api/apps/<app>/links` | admin | `[{id,label,createdAt,expiresAt,expired}]` |
| `DELETE /api/apps/<app>/links/<id>` | admin | 204. The link's URLs answer 404 from then on |
| `POST /api/apps/<app>/releases/<version>/withdraw` | admin | 200 release. Withdraws every platform of the release |
| `POST /api/apps/<app>/releases/<version>/restore` | admin | 200 release |
| `POST /api/apps/<app>/uploads` | admin, publish(app) | start an upload, see below |
| `PUT /api/apps/<app>/uploads/<id>/files/<name>` | same | raw body stream, checked against the declared size and sha256 → 204 |
| `POST /api/apps/<app>/uploads/<id>/commit` | same | publish → 201 release |

App views carry `private` (true or false) and `urls`: `page`, `download`, `updateBase`, `icon` when there is one,
`feeds` (`{"mac": ".../appcast.xml", "windows": ".../appcast-windows.xml"}` for sparkle,
`{"mac": ".../latest-mac.yml", "windows": ".../latest.yml"}` for electron, never `ios`), and `feed`,
the macOS feed, for older readers. Release views are `release.json` with a `url` on each
file.

Starting an upload publishes one platform:
`{version, platform?, build?, notes?, minimumSystemVersion?, bundleIdentifier?, edSignature?, files:[{name,role,size,sha256}]}`.
`platform` defaults to `mac`, so older CLIs keep working. The server checks that:
- the version is `X.Y.Z` or `X.Y.Z-beta.N`, and either
  - **a new release:** no release has this version, the version is strictly newer than
    **every** existing release it's checked against, withdrawn ones included, and
    `build` (which defaults to the scheme above) is higher than each of their builds; or
  - **a new platform for an existing release:** the release has no files for this
    platform yet (else 409 `already_published`), isn't withdrawn (else 409
    `release_withdrawn`), and is newer than every other release it's checked against
    with files for this platform (else 409 `version_not_newer`). `build`, if given, must equal the release's
    build (else 409 `build_mismatch`); if not given, it's the release's build. File names
    must not clash with the release's files (else 409 `file_exists`).

  A beta is checked against every release. A stable release is checked against the
  stable ones only, so a fix for the stable version can ship while a later version is
  in beta: 1.0.1 publishes after 1.1.0-beta.1, and beta installs stay on the beta.
  A new release's `build` still has to keep the order of the versions across both
  channels: higher than the build of every older release, and lower than the build
  of every newer one (else 409 `build_not_higher` or `build_not_lower`). The default
  builds always do.
- the file names are safe (`^[A-Za-z0-9._-]+$`, no leading dot), and the files are
  exactly what the role table allows for the app's updater and this platform. An
  `installer` ends in `.exe` or `.msi` (`.exe` only for electron).
- the sizes are at most 4 GiB.
- `minimumSystemVersion`, if given, looks like `13.0` on macOS (`^\d{1,2}(\.\d{1,2}){0,2}$`)
  and like `10.0` or `10.0.17763` on Windows (`^\d{1,2}(\.\d{1,5}){0,2}$`). iOS takes the macOS form.
- `bundleIdentifier` is given for iOS and for no other platform.
- `edSignature` is given for sparkle apps (base64 of 64 bytes) on macOS and Windows, and
  not for electron apps or iOS.

It returns 201 `{uploadId, expiresAt, version, build}`.

On commit, the server:
- checks that every file arrived and matches its size and sha256
- for sparkle, verifies `edSignature` as Ed25519 over the bytes of the platform's update
  file (the DMG or the installer) with the app's `sparklePublicKey`, and rejects with 422
  if it doesn't verify
- computes sha512 (base64)
- under the app lock, checks the version rules above again. Another platform may have
  committed the release in the meantime: a new release that now exists is checked as a
  new platform for it.
- moves the files into `releases/<version>/` and writes `release.json` last. A new
  platform's files join the existing release. The release's notes are kept, unless
  they're empty and the upload has notes. When both have notes and they differ, the
  upload's become that platform's own notes. A leftover file from an interrupted commit (in the folder
  but not in `release.json`) is replaced.

Re-running a commit that already succeeded returns 409 `already_published`.

## CLI (`apps`)

- Config: `~/.config/apps/config.json` → `{"remotes":{"moulik":{"url":"https://apps.moulik.dev"}},"appleIssuerId":"..."}`.
- Admin tokens are kept in the macOS keychain via `@napi-rs/keyring`, service `apps-cli`,
  account `<remote name>`.
- Sparkle private keys are kept in the keychain too, service `apps-cli-sparkle`, account
  `<remote>/<app>`. The format is base64 of the 32-byte Ed25519 seed, which is Sparkle 2's
  format (`generate_keys -x` / `sign_update --ed-key-file`). Signatures match
  `sign_update` byte for byte. Sparkle's legacy 96-byte format isn't supported. The same
  key signs Windows installers for WinSparkle.
- Environment overrides for CI: `APPS_TOKEN` (used instead of the keychain),
  `SPARKLE_PRIVATE_KEY` (base64 seed).
- Every command takes `--json` for script-safe output and `-C <dir>` for the app repo.

| Command | What |
| --- | --- |
| `apps remote add <name> <url>` / `remove <name>` / `list` | manage remotes |
| `apps login <remote> [--token-stdin]` | prompt for the admin token (hidden), check it with `whoami`, store it |
| `apps logout <remote>` | forget the token |
| `apps create <app> --remote <r> --updater sparkle\|electron [--title T] [--kind native\|electron] [--platforms mac,windows,ios] [--private]` | create the app on the remote (for sparkle: generate an Ed25519 key pair, keep the private key in the keychain, send the public key) and write `apps.json` with a default build for each platform. `--platforms` defaults to `mac`. `--private` makes it a private app and a link labelled `updates` that never expires, and prints the feed URLs with its key. A re-run that finds the app makes no link |
| `apps init [--repo owner/name] [--signing-dir ~/.config/predictor-release]` | in a repo with `apps.json`: create the GitHub `production` environment, allowed only from `<prefix>*` tags, one rule per `tagPrefix` entry (existing rules stay); set the environment secrets (below) for the platforms in `builds`; write `.github/workflows/release.yml` if missing (calling the reusable workflows when the repo's owner is `Moulik-Budhiraja`, and running the composite actions in its own jobs otherwise); for a public repo, require approval for workflows from every external contributor's fork pull request and say that the runner must allowlist the repo; print what the app must contain for each platform |
| `apps publish --version X [--platform mac\|windows\|ios] [--build N] [--notes-file f] [--minimum-system-version v] [--icon png]` and the platform's files: `--dmg p [--zip p] [--blockmap p]` for macOS, `--installer p [--blockmap p]` for Windows, `--ipa p --bundle-id id` for iOS | read `apps.json`, sign the update file for sparkle, upload with progress, commit, set the icon if given (a failure there only warns), print the release. `--platform` defaults to `windows` when `--installer` is given and to `mac` otherwise. A version `X.Y.Z-beta.N` publishes to the beta channel; there's no other switch |
| `apps icon <png>` / `apps icon --remove` | set the app's icon, or remove it (admin) |
| `apps releases [--app a --remote r]` | list releases, with their platforms. Logged in it reads the admin API, which includes withdrawn ones; otherwise it follows `releases.json`'s `next` pages |
| `apps withdraw <version>` / `apps restore <version>` | admin |
| `apps token create\|list\|revoke` | manage publish tokens for the current app |
| `apps visibility [public\|private]` | show whether the app is private, or change it (admin). Going private says how installed copies keep their updates |
| `apps link create [--label L] [--expires 30d\|12h\|2w\|90m\|2027-01-31\|never]` | make a link (admin) and print its page and feed URLs. `--expires` defaults to `30d` |
| `apps link list` / `apps link revoke <id>` | list the app's links without their keys, or revoke one (admin) |
| `apps status [--expect X.Y.Z] [--platform p] [--channel stable\|beta]` | the current app, its remote, and for each platform in `builds` (or just `--platform`) the channel's latest release and whether its live feed matches. `--channel` defaults to the channel of `--expect`, else `stable`. `--json` gives `{..., channel, platforms: [{platform, latest, feed, ok}], ok}`, and the exit code is 1 if any platform is off. It sends the token when there is one, so a private app's feeds answer |
| `apps build-number <version>` | print the default build for a version |

Secrets that `apps init` sets on the GitHub `production` environment:
- always: `APPS_TOKEN`, a new publish token for this app, and `SPARKLE_PRIVATE_KEY`
  (sparkle only), from the keychain
- with a `mac` build: `APPLE_CERTIFICATE_BASE64`, `APPLE_CERTIFICATE_PASSWORD`, from
  `<signing-dir>/developer-id.p12` and `certificate-password`; `APPLE_API_KEY_BASE64`,
  `APPLE_KEY_ID`, `APPLE_ISSUER_ID`, from `<signing-dir>/AuthKey_<id>.p8`, with the
  issuer from config, asked for once
- with a `windows` build: `AZURE_TENANT_ID`, `AZURE_CLIENT_ID`, `AZURE_CLIENT_SECRET`,
  `AZURE_SIGNING_ENDPOINT`, `AZURE_SIGNING_ACCOUNT`, `AZURE_SIGNING_PROFILE` and
  `AZURE_SIGNING_PUBLISHER`, from `<signing-dir>/azure-signing.json`:
  `{"tenantId","clientId","clientSecret","endpoint","account","profile","publisher"}`.
  `publisher` is the subject name on the Artifact Signing certificate profile.
- with an `ios` build: `IOS_CERTIFICATE_BASE64`, `IOS_CERTIFICATE_PASSWORD` and
  `IOS_PROFILE_BASE64`, from `<signing-dir>/ios-distribution.p12`,
  `ios-distribution-password` and `<app>.mobileprovision`. If there are any
  `<app>.<extension>.mobileprovision` files, `IOS_EXTENSION_PROFILES_BASE64` holds them,
  one a line

## Release workflows

The release steps live in three composite actions, `actions/release-mac`,
`actions/release-windows` and `actions/release-ios`. An app repo runs them in one of two forms, and `apps init`
writes the right one into `.github/workflows/release.yml`. Both forms run the same steps.
The jobs run in parallel and publish on their own, so one platform failing doesn't hold
back the others. Re-running a failed job publishes its platform into the same release.

**The cross-owner rule.** GitHub's `secrets: inherit` only passes secrets to a reusable
workflow owned by the same user, organization or enterprise as the caller. Environment
secrets don't cross either, even though the called job declares `environment:
production`. A repo owned by `Moulik-Budhiraja` can call the reusable workflows. A repo
owned by anyone else, such as `Proletic`, gets only `github_token` there, so it must use
the composite actions in its own jobs. That covers every app on the `proletic` remote.

**Same owner (`Moulik-Budhiraja/*`): reusable workflows.**
```yaml
name: Release
on:
  push:
    tags: ['v*']
jobs:
  mac:
    uses: Moulik-Budhiraja/app-hosting/.github/workflows/release-mac.yml@main
    secrets: inherit
  windows:
    uses: Moulik-Budhiraja/app-hosting/.github/workflows/release-windows.yml@main
    secrets: inherit
```
`release-mac.yml`, `release-windows.yml` and `release-ios.yml` (`on: workflow_call`) are thin wrappers: one
job with `environment: production`, `timeout-minutes: 90` and a non-cancelling
concurrency group per repo and platform. It checks out the app, checks out
`Moulik-Budhiraja/app-hosting` into `.apps-tooling` at `tooling-ref`, and runs
`./.apps-tooling/actions/release-<platform>` with `checkout: false` and each secret as
its own input (`apps-token: ${{ secrets.APPS_TOKEN }}` and so on). Their inputs:
- `directory`: the folder holding `apps.json`, for monorepos. Default `.`.
- `tooling-ref`: the ref of `Moulik-Budhiraja/app-hosting` to take the action, scripts
  and CLI from. Default `main`. GitHub doesn't tell a called workflow its own ref, so a
  caller that pins `@<ref>` should pass the same ref.
- `build-secrets`: names of extra secrets the build `command` needs, separated by
  spaces, commas or newlines, such as `with: { build-secrets: GOOGLE_OAUTH_CLIENT_BASE64 }`.
  Default empty. The caller can't put secret values in `with:` here, so the wrapper
  picks the named secrets from `secrets: inherit` in a step of its own
  (`scripts/common/build-env.mjs from-secrets`) and passes them to the action as
  `build-env`. That step is the only one that sees `toJSON(secrets)`, and it runs only
  when `build-secrets` is set.
- `notes-file`: passed to the action, see below.
- `runs-on` (`release-windows.yml` only): see below.

**Other owners: composite actions in the caller's job.** The caller's job declares the
runner, the environment, the timeout and the concurrency group itself, and passes each
secret the action uses as its own input. Because the job runs in the caller repo with
`environment: production`, `secrets.<NAME>` reads that environment's secrets, which stay
limited to tags. The action never sees the repo's other secrets.
```yaml
name: Release
on:
  push:
    tags: ['v*']
permissions:
  contents: read
jobs:
  mac:
    runs-on: [self-hosted, macos-ephemeral]
    environment: production
    timeout-minutes: 90
    concurrency:
      group: release-mac-${{ github.repository }}
      cancel-in-progress: false
    steps:
      - uses: Moulik-Budhiraja/app-hosting/actions/release-mac@main
        with:
          apps-token: ${{ secrets.APPS_TOKEN }}
          sparkle-private-key: ${{ secrets.SPARKLE_PRIVATE_KEY }}
          apple-certificate-base64: ${{ secrets.APPLE_CERTIFICATE_BASE64 }}
          apple-certificate-password: ${{ secrets.APPLE_CERTIFICATE_PASSWORD }}
          apple-api-key-base64: ${{ secrets.APPLE_API_KEY_BASE64 }}
          apple-key-id: ${{ secrets.APPLE_KEY_ID }}
          apple-issuer-id: ${{ secrets.APPLE_ISSUER_ID }}
  windows:
    runs-on: [self-hosted, windows]
    environment: production
    timeout-minutes: 90
    concurrency:
      group: release-windows-${{ github.repository }}
      cancel-in-progress: false
    steps:
      - uses: Moulik-Budhiraja/app-hosting/actions/release-windows@main
        with:
          apps-token: ${{ secrets.APPS_TOKEN }}
          sparkle-private-key: ${{ secrets.SPARKLE_PRIVATE_KEY }}
          azure-tenant-id: ${{ secrets.AZURE_TENANT_ID }}
          azure-client-id: ${{ secrets.AZURE_CLIENT_ID }}
          azure-client-secret: ${{ secrets.AZURE_CLIENT_SECRET }}
          azure-signing-endpoint: ${{ secrets.AZURE_SIGNING_ENDPOINT }}
          azure-signing-account: ${{ secrets.AZURE_SIGNING_ACCOUNT }}
          azure-signing-profile: ${{ secrets.AZURE_SIGNING_PROFILE }}
          azure-signing-publisher: ${{ secrets.AZURE_SIGNING_PUBLISHER }}
          build-env: |
            GOOGLE_OAUTH_CLIENT_BASE64=${{ secrets.GOOGLE_OAUTH_CLIENT_BASE64 }}
```
Electron apps leave out `sparkle-private-key`, and `build-env` is only for builds that
need secrets of their own. The action takes the scripts and CLI from its own copy of the
repo, at the ref after `@`, so it has no `tooling-ref`. Its inputs, all default empty
unless noted:
- `apps-token`: `APPS_TOKEN`, the app's publish token.
- `sparkle-private-key`: `SPARKLE_PRIVATE_KEY`, for Sparkle apps.
- macOS: `apple-certificate-base64`, `apple-certificate-password`, `apple-api-key-base64`,
  `apple-key-id`, `apple-issuer-id` (the `APPLE_*` secrets).
- Windows: `azure-tenant-id`, `azure-client-id`, `azure-client-secret`,
  `azure-signing-endpoint`, `azure-signing-account`, `azure-signing-profile`,
  `azure-signing-publisher` (the `AZURE_*` secrets).
- `build-env`: variables for the build command only, see below.
- `notes-file`: a release notes file, relative to the repo root, for apps whose tags
  carry no message, such as lightweight tags or notes kept in `CHANGELOG.md`. When it
  holds text other than whitespace, it's the release notes. Otherwise (unset, missing
  or blank) the annotated tag's message is, as before, with a warning if it was set.
  It must stay inside the repo: no absolute path and no `..`. The build command can
  write it. A step before the action can too, but that step must check the repo out
  itself and pass `checkout: false`, because checking out removes untracked files.
- `directory`: as above. Default `.`.
- `checkout`: check out the calling repo first. Default `true`; the wrappers pass `false`.
- `secrets` and `build-secrets`, deprecated: the job's whole secrets context as JSON
  (`${{ toJSON(secrets) }}`), and names to pick from it for the build. They hand the
  action every secret in the repo, and GitHub's malicious-workflow check held a test run
  that passed `toJSON(secrets)` to the action. The action still reads
  them, prints a deprecation warning, and prefers a named input over the same secret in
  the JSON. They will be removed once no caller uses them.

**`build-env`** covers secrets the app bundles or uses at build time, such as an OAuth
client file, kept in the `production` environment. It takes the form `$GITHUB_ENV` uses:
`NAME=value` lines, and for a value that may hold a newline, a `NAME<<DELIMITER` line,
the value, and a line holding only `DELIMITER`:
```yaml
build-env: |
  GOOGLE_OAUTH_CLIENT_BASE64=${{ secrets.GOOGLE_OAUTH_CLIENT_BASE64 }}
  SIGNING_PEM<<END_SIGNING_PEM
  ${{ secrets.SIGNING_PEM }}
  END_SIGNING_PEM
```
A multi-line secret in the `NAME=value` form leaves lines that aren't `NAME=value`, and
the run fails on them; pick a delimiter that can't appear in the value. Early in the
job, `scripts/common/build-env.mjs mask` checks the text and masks every line of every
value with `::add-mask::`, so values that didn't come straight from `secrets` are hidden
too. The build step then runs the build through `scripts/common/with-build-secrets.mjs`.
That script starts `build-release.sh` (Mac) or `build-release.ps1` (Windows) with each
variable under its own name, and without the `build-env` text itself, so the build never
sees anything else. Only the build step gets them, not publishing. The run fails before
building if a value is empty (usually a secret that isn't set), a line is malformed, a
name repeats, or a name would replace a variable the build step already sets (such as
`VERSION` or `AZURE_CLIENT_ID`). Errors give line numbers, never line text, and the
script prints only the names. With no build secrets, the build step runs the build
script directly. `release-local.sh` takes the same variables from the shell that runs it.

The action's steps, on every platform (iOS has no deprecated inputs to warn about, and no
Sparkle key):

1. Warn if the deprecated `secrets` or `build-secrets` inputs are set.
2. Check out the app repo with `fetch-depth: 0` (unless `checkout` is false), and copy the
   action repo's `scripts` and `cli` to `$RUNNER_TEMP/apps-tooling` (`APPS_TOOLING`).
3. Set up Node 24. `scripts/common/read-config.sh <apps.json> <platform>` reads
   `apps.json`.
4. Fail at once if `APPS_TOKEN` didn't arrive, which means the job lacks
   `environment: production`, the `apps-token` input, or the secret itself.
5. Check and mask `build-env`.
6. `scripts/common/check-tag.sh <tag> <prefix>...` checks the tag against every
   `tagPrefix` and that the tagged commit is on `origin/main`, or on a branch that
   `releaseBranches` allows (`RELEASE_BRANCHES`). The longest prefix the tag starts
   with gives the version, so overlapping prefixes such as `v` and `v-win` pick the
   more specific one. A beta tag gets its beta build.
7. The job skips the rest if `scripts/common/published.sh` finds the version live with
   files for its platform in `/<app>/releases/<version>.json`, for example after a local
   release or a re-run. It and `check-feed.sh` send `APPS_TOKEN` as a bearer token when
   it's set, so they can read a private app.
8. Build the CLI (`npm ci && npm run build` in `$APPS_TOOLING/cli`).
9. Build, sign and verify (per platform, below).
10. `scripts/common/release-notes.sh` picks the release notes: `notes-file` when it has
    text, otherwise the annotated tag's message. A lightweight tag has no message.
11. `apps publish --platform <platform>`, with `APPS_TOKEN` and `SPARKLE_PRIVATE_KEY`.
12. `scripts/common/check-feed.sh` checks that the platform's live feed offers the new
    version: the beta feed for a beta, the stable feed otherwise.

### macOS (`release-mac.yml`, `actions/release-mac`)

Runs on `[self-hosted, macos-ephemeral]`.

The runner controller on ralph (`Proletic/macos-runner`) gives each queued job a fresh
Tart VM. For personal-account repos it takes jobs from private repos, and from public
repos only if they are in the `publicRepositories` list of its `personal` source, so
fork pull requests can't reach the machine. A public app repo must be on that list and
must require approval for workflows from all external contributors (`apps init` sets the
latter). Until the repo is listed its release job stays queued, and since account sources
don't look for old queued jobs, the run has to be cancelled and re-run after listing it.

Its build steps:
1. `scripts/mac/keychain.sh`: create a throwaway keychain with the Developer ID. Save the
   original search list and restore it at the end, `if: always()`.
2. Build: native runs `command` and then `scripts/mac/sign-app.sh`,
   `notarize.sh <app>` and `make-dmg.sh`. Electron runs `command` with the
   electron-builder variables set, then `notarize.sh <dmg>` if it isn't stapled.
3. Verify with `codesign --verify --deep --strict`, `spctl --assess`, and
   `xcrun stapler validate` on the app and the DMG.
4. Publish with `--icon`, the PNG that `scripts/mac/app-icon.sh` made from the built app.
5. Delete the keychain and remove the key files, `if: always()`.

Apple's timestamp server sometimes fails, so signing and notarizing are retried up to 3
times.

### Windows (`release-windows.yml`, `actions/release-windows`)

`release-windows.yml` takes one more input, `runs-on`: a JSON array of runner labels,
default `["self-hosted", "windows"]`. Pass `'"windows-latest"'` to use GitHub's hosted
runner. With the action, the caller's job sets `runs-on` itself.

The `[self-hosted, windows]` pool runs on the Windows machine at home: each job gets a
fresh Windows 11 x64 Hyper-V VM, deleted afterwards, which can't reach the LAN. Its
image has Git, Node LTS, PowerShell 7, Python 3, Visual Studio 2022 Build Tools (C++
desktop, MSBuild), the .NET SDK (LTS), the Windows SDK (`signtool`), the Artifact Signing
client tools and 7-Zip; the image's README lists the versions. The pool serves repos
under `Moulik-Budhiraja` and `Proletic`. Like the macOS runner, it takes jobs from
private repos, and from public repos only if they're on its controller's allowlist and
require approval for workflows from all external contributors.

Any runner needs Git for Windows, with its `bash` ahead of WSL's on `PATH` (it runs the
shared scripts), and PowerShell 7. The workflow installs Node 24 and the .NET 8 runtime
that signing needs. Scripts keep LF line endings (`scripts/.gitattributes`) so bash can
run them from a Windows checkout.

Its build steps, in `scripts/windows/build-release.ps1`:
1. Run `command` with the variables from `builds.windows` above.
2. Check that the installer (and blockmap, when configured) exists.
3. For native builds, sign the installer with `sign.ps1` if `Get-AuthenticodeSignature`
   doesn't already report it `Valid`. Electron builds fail instead (see above).
4. Verify: the installer's signature is `Valid` and timestamped. If the installer's
   `ProductVersion` is set, it must start with the version. For a beta, starting with
   its `X.Y.Z` part is enough.
5. Publish with `--installer`, `--blockmap`, `--minimum-system-version` from
   `builds.windows`, and `--icon` from `builds.windows.icon` when set.

`sign.ps1` uses Microsoft's `ArtifactSigning` PowerShell module (`Invoke-ArtifactSigning`,
formerly `TrustedSigning`), which fetches `signtool` and the Artifact Signing client
itself, with SHA-256 digests and Microsoft's timestamp server
(`http://timestamp.acs.microsoft.com`). It authenticates only with the
`AZURE_TENANT_ID`, `AZURE_CLIENT_ID` and `AZURE_CLIENT_SECRET` of an Entra app
registration that has the Artifact Signing Certificate Profile Signer role; the other
Azure credential types are turned off so CI never waits on a login. Signing is retried
up to 3 times.

### iOS (`release-ios.yml`, `actions/release-ios`)

Runs on `[self-hosted, macos-ephemeral]`, like the Mac job. An iOS app is signed with an
Apple Distribution certificate and an **ad hoc** profile, so it installs from the
download page on the devices the profile lists, without the App Store. Its inputs are
`apps-token`, `ios-certificate-base64`, `ios-certificate-password` and
`ios-profile-base64`, and `ios-extension-profiles-base64` for an app with extensions.

Its build steps, in `scripts/ios/build-release.sh`:
1. Run `command` with `VERSION` and `BUILD`. It doesn't see the signing secrets.
2. Take the app out of the archive. It has to be built for devices, with the release's
   version and build, and so do its extensions.
3. Check the profile: it has to be ad hoc, for this bundle ID, and not expired. The run
   warns when it has 30 days or less left. Then embed it in the app. Each extension's
   profile is found by bundle ID, goes through the same checks, has to list the same
   devices as the app's, and is embedded in the extension.
4. Import the certificate into a keychain of its own, pick the identity the profile
   names, and sign the frameworks, the extensions and then the app. `entitlements.mjs` gives the app its
   identity from the profile and what `entitlements` asks for. A profile's own list isn't
   signed in, because it holds wildcards and things the app never asked for. The keychain is deleted at the end.
5. Verify the signature, and pack `dist/apps-release/<ipaName>-<version>.ipa`.
6. Publish with `--ipa`, `--bundle-id`, `--minimum-system-version` from
   `MinimumOSVersion`, and `--icon` from `builds.ios.icon` when set.

Installed copies stop opening when the profile or the certificate expires, so ship a
build with a new profile before then. To add a device, register it, make the profile
again (the extensions' too), update `IOS_PROFILE_BASE64` and
`IOS_EXTENSION_PROFILES_BASE64`, and release a new version. Apple allows 100 iPhones
and 100 iPads a year.

## Notes from building it

- Reverse proxies in front of the server need `client_max_body_size 0;` and
  `proxy_request_buffering off;`, or large uploads fail. Don't put the upload hostname
  behind Cloudflare's proxy, which caps request bodies at 100 MB.
- The server reads the whole update file into memory to check its Sparkle signature,
  which is fine for normal app sizes.
- The macOS workflow fails if the built app's `CFBundleShortVersionString` or
  `CFBundleVersion` doesn't match the tag. It passes `--minimum-system-version` from
  `LSMinimumSystemVersion`, and `--notes-file` from an annotated tag's message.
- macOS release output goes to `dist/apps-release/` in the app repo. That folder holds a
  `.gitignore` of `*`, so it never shows in `git status` or gets committed.
- `scripts/mac/app-icon.sh <App.app> <out.png>` writes a 256-pixel PNG of the app's
  icon, from the `.icns` in `CFBundleIconFile` or, for asset catalog icons
  (`CFBundleIconName`), by asking AppKit to draw it. It writes nothing for an app with
  no icon of its own, so the page shows the initial rather than the generic app icon.
- `scripts/mac/release-local.sh <version>` runs the macOS pipeline from a Mac when the
  runner is down. `DRY_RUN=1` stops after signing. There's no local Windows release yet.
- Artifact Signing signs with a certificate that lasts 3 days, but the timestamp keeps
  every signature valid after it expires. Nothing needs re-signing.
- Not supported yet: separate x64 and arm64 Windows builds (WinSparkle's
  `sparkle:os="windows-x64"`), Linux, iOS apps with extensions, and withdrawing one platform of a release.
