#!/usr/bin/env bash
# Builds and signs an iOS release as apps.json describes it (builds.ios), for
# the devices its ad hoc profile lists. Run it from the app repo (the folder
# holding apps.json):
#
#   VERSION=1.2.3 BUILD=100200300 scripts/ios/build-release.sh [apps.json] >> "$GITHUB_OUTPUT"
#
# The build command leaves an unsigned .xcarchive. This script puts the profile
# in the app inside it, signs the app, and packs it as an .ipa.
#
# Prints ipa=, bundle_id=, minimum_system_version= and icon= lines. Everything
# else goes to stderr.
#
# Env: VERSION, BUILD, and the signing files as IOS_CERTIFICATE_BASE64 or
# IOS_CERTIFICATE_PATH (.p12), IOS_CERTIFICATE_PASSWORD, and IOS_PROFILE_BASE64
# or IOS_PROFILE_PATH (.mobileprovision). The build command doesn't see them.
set -euo pipefail
exec 3>&1 1>&2
here=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
# shellcheck source=scripts/mac/lib.sh
source "$here/../mac/lib.sh"

config=${1:-apps.json}
: "${VERSION:?VERSION is unset}" "${BUILD:?BUILD is unset}"
[[ $VERSION =~ ^[0-9]+\.[0-9]+\.[0-9]+(-beta\.[0-9]+)?$ ]] || die "VERSION must look like 1.2.3 or 1.2.3-beta.1"
[[ $BUILD =~ ^[0-9]+$ ]] || die "BUILD must be a whole number"
export VERSION BUILD
: "${IOS_CERTIFICATE_PASSWORD:?IOS_CERTIFICATE_PASSWORD is unset}"
[[ -n ${IOS_CERTIFICATE_BASE64:-}${IOS_CERTIFICATE_PATH:-} ]] || die "set IOS_CERTIFICATE_BASE64 or IOS_CERTIFICATE_PATH"
[[ -n ${IOS_PROFILE_BASE64:-}${IOS_PROFILE_PATH:-} ]] || die "set IOS_PROFILE_BASE64 or IOS_PROFILE_PATH"

settings=$("$here/../common/read-config.sh" "$config" ios)
setting() {
  local line
  line=$(grep -m1 "^$1=" <<<"$settings" || true)
  printf '%s' "${line#*=}"
}
command=$(setting command)
archive=$(setting archive)
ipa_name=$(setting ipa_name)
entitlements=$(setting entitlements)
plist() { /usr/libexec/PlistBuddy -c "Print :$2" "$1" 2>/dev/null || true; }

out_dir="dist/apps-release"
mkdir -p "$out_dir"
[[ -f $out_dir/.gitignore ]] || printf '*\n' > "$out_dir/.gitignore"

note "building: $command"
rm -rf "$archive"
env -u IOS_CERTIFICATE_BASE64 -u IOS_CERTIFICATE_PATH -u IOS_CERTIFICATE_PASSWORD -u IOS_PROFILE_BASE64 -u IOS_PROFILE_PATH bash -c "$command"
[[ -d $archive ]] || die "the build command didn't produce $archive"

work=$(mktemp -d "${RUNNER_TEMP:-${TMPDIR:-/tmp}}/apps-ios.XXXXXX")
chmod 700 "$work"
keychain="$work/release.keychain-db"
security list-keychains -d user | sed 's/^[[:space:]]*"//; s/"[[:space:]]*$//' > "$work/original-keychains"
cleanup() {
  local originals=() existing
  while IFS= read -r existing; do
    [[ -n $existing ]] && originals+=("$existing")
  done < "$work/original-keychains"
  (( ${#originals[@]} )) && security list-keychains -d user -s "${originals[@]}"
  security delete-keychain "$keychain" >/dev/null 2>&1 || true
  rm -rf "$work"
}
trap cleanup EXIT

mkdir "$work/Payload"
found=("$archive"/Products/Applications/*.app)
[[ ${#found[@]} == 1 && -d ${found[0]} ]] || die "$archive should hold one app"
app="$work/Payload/$(basename "${found[0]}")"
ditto "${found[0]}" "$app"
[[ $(plist "$app/Info.plist" CFBundleSupportedPlatforms:0) == iPhoneOS ]] || die "$(basename "$app") isn't built for iOS devices"
[[ $(plist "$app/Info.plist" CFBundleShortVersionString) == "$VERSION" ]] || die "the app says version '$(plist "$app/Info.plist" CFBundleShortVersionString)', expected $VERSION; the build command must use \$VERSION"
[[ $(plist "$app/Info.plist" CFBundleVersion) == "$BUILD" ]] || die "the app says build '$(plist "$app/Info.plist" CFBundleVersion)', expected $BUILD; the build command must use \$BUILD"
# Each extension needs its own profile, which this script doesn't take yet.
[[ -z $(find "$app" -name '*.appex' -print -quit) ]] || die "apps with extensions aren't supported yet"

# The profile
profile="$work/app.mobileprovision"
if [[ -n ${IOS_PROFILE_BASE64:-} ]]; then
  printf '%s' "$IOS_PROFILE_BASE64" | tr -d '\r\n ' | base64 --decode > "$profile"
else
  cp "$IOS_PROFILE_PATH" "$profile"
fi
security cms -D -i "$profile" > "$work/profile.plist" 2>/dev/null || die "couldn't read the provisioning profile"
bundle=$(plist "$app/Info.plist" CFBundleIdentifier)
allowed=$(plist "$work/profile.plist" Entitlements:application-identifier)
[[ ${allowed#*.} == "$bundle" ]] || die "the profile is for ${allowed#*.}, and the app is $bundle"
[[ -n $(plist "$work/profile.plist" ProvisionedDevices:0) ]] || die "the profile lists no devices; it has to be an ad hoc profile"
[[ $(plist "$work/profile.plist" Entitlements:get-task-allow) != true ]] || die "that's a development profile; make an ad hoc one"
expires=$(plutil -extract ExpirationDate raw -o - "$work/profile.plist")
expires_at=$(date -j -u -f '%Y-%m-%dT%H:%M:%SZ' "$expires" +%s) || die "couldn't read the profile's expiry date"
left=$(( (expires_at - $(date +%s)) / 86400 ))
(( expires_at > $(date +%s) )) || die "the profile expired on ${expires%T*}"
(( left > 30 )) || echo "::warning::The iOS profile expires on ${expires%T*}. Installed copies stop opening then; ship a build with a new profile first."
note "profile: $(plist "$work/profile.plist" Name), $(plutil -extract ProvisionedDevices raw -o - "$work/profile.plist") devices, until ${expires%T*}"
cp "$profile" "$app/embedded.mobileprovision"
# In two steps: some versions of plutil refuse JSON for a file with dates in it, even for a part without any.
plutil -extract Entitlements xml1 -o "$work/allowed.plist" "$work/profile.plist"
plutil -convert json -o "$work/allowed.json" "$work/allowed.plist"
if [[ -n $entitlements ]]; then
  [[ -f $entitlements ]] || die "$entitlements doesn't exist"
  plutil -convert json -o "$work/asked.json" "$entitlements"
fi
node "$here/entitlements.mjs" "$work/allowed.json" "$bundle" ${entitlements:+"$work/asked.json"} > "$work/entitlements.json"
plutil -convert xml1 -o "$work/entitlements.plist" "$work/entitlements.json"

# The certificate, in a keychain of its own
p12="$work/signing.p12"
if [[ -n ${IOS_CERTIFICATE_BASE64:-} ]]; then
  printf '%s' "$IOS_CERTIFICATE_BASE64" | tr -d '\r\n ' | base64 --decode > "$p12"
else
  cp "$IOS_CERTIFICATE_PATH" "$p12"
fi
chmod 600 "$p12"
password=$(openssl rand -hex 24)
security create-keychain -p "$password" "$keychain"
security set-keychain-settings -lut 21600 "$keychain"
security unlock-keychain -p "$password" "$keychain"
security import "$p12" -k "$keychain" -P "$IOS_CERTIFICATE_PASSWORD" -T /usr/bin/codesign >/dev/null
security set-key-partition-list -S apple-tool:,apple:,codesign: -s -k "$password" "$keychain" >/dev/null
rm -f "$p12"
if [[ ${CI:-} == true ]]; then
  security list-keychains -d user -s "$keychain"
else
  originals=()
  while IFS= read -r existing; do [[ -n $existing ]] && originals+=("$existing"); done < "$work/original-keychains"
  security list-keychains -d user -s "$keychain" ${originals[@]+"${originals[@]}"}
fi

# The identity has to be one the profile names, or iOS refuses the app.
identity=''
count=$(plutil -extract DeveloperCertificates raw -o - "$work/profile.plist")
for (( i = 0; i < count; i++ )); do
  sha=$(plutil -extract "DeveloperCertificates.$i" raw -o - "$work/profile.plist" | base64 --decode | shasum -a 1 | cut -d' ' -f1 | tr '[:lower:]' '[:upper:]')
  if security find-identity -p codesigning "$keychain" | grep -q "$sha"; then identity=$sha; fi
done
[[ -n $identity ]] || die "the certificate isn't one the profile names; make the profile again with this certificate"

sign() { codesign --force --keychain "$keychain" --sign "$identity" --timestamp=none "$@"; }
while IFS= read -r nested; do
  sign "$nested"
done < <(find "$app" -depth \( -name '*.framework' -o -name '*.dylib' \) -print)
sign --entitlements "$work/entitlements.plist" --generate-entitlement-der "$app"
codesign --verify --deep --strict "$app"

ipa="$out_dir/$ipa_name-$VERSION.ipa"
rm -f "$ipa"
ipa_path="$PWD/$ipa"
(cd "$work" && zip -qry "$ipa_path" Payload)
note "packed $ipa"
{
  echo "ipa=$ipa"
  echo "bundle_id=$bundle"
  echo "minimum_system_version=$(plist "$app/Info.plist" MinimumOSVersion)"
  echo "icon=$(setting icon)"
} >&3
