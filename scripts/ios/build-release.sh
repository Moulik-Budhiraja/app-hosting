#!/usr/bin/env bash
# Builds and signs an iOS release as apps.json describes it (builds.ios), for
# the devices its ad hoc profile lists. Run it from the app repo (the folder
# holding apps.json):
#
#   VERSION=1.2.3 BUILD=100200300 scripts/ios/build-release.sh [apps.json] >> "$GITHUB_OUTPUT"
#
# The build command leaves an unsigned .xcarchive. This script puts the profile
# in the app inside it, signs the app and its extensions, and packs it as an .ipa.
#
# Prints ipa=, bundle_id=, minimum_system_version= and icon= lines. Everything
# else goes to stderr.
#
# Env: VERSION, BUILD, and the signing files as IOS_CERTIFICATE_BASE64 or
# IOS_CERTIFICATE_PATH (.p12), IOS_CERTIFICATE_PASSWORD, and IOS_PROFILE_BASE64
# or IOS_PROFILE_PATH (.mobileprovision). An app with extensions also needs a
# profile for each: IOS_EXTENSION_PROFILES_BASE64 (one a line) or
# IOS_EXTENSION_PROFILES_PATH (a folder of them). The build command doesn't see
# any of these.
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
env -u IOS_CERTIFICATE_BASE64 -u IOS_CERTIFICATE_PATH -u IOS_CERTIFICATE_PASSWORD -u IOS_PROFILE_BASE64 -u IOS_PROFILE_PATH -u IOS_EXTENSION_PROFILES_BASE64 -u IOS_EXTENSION_PROFILES_PATH bash -c "$command"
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

# The profiles
# Checks a profile for the app or extension at $2, embeds it there, and writes
# what to sign it with to $1.entitlements.plist. $3 is its entitlements file.
prepare() {
  local base=$1 target=$2 asked=$3 bundle allowed expires expires_at left
  security cms -D -i "$base.mobileprovision" > "$base.plist" 2>/dev/null || die "couldn't read the provisioning profile"
  bundle=$(plist "$target/Info.plist" CFBundleIdentifier)
  allowed=$(plist "$base.plist" Entitlements:application-identifier)
  [[ ${allowed#*.} == "$bundle" ]] || die "the profile is for ${allowed#*.}, and $(basename "$target") is $bundle"
  [[ -n $(plist "$base.plist" ProvisionedDevices:0) ]] || die "the profile for $bundle lists no devices; it has to be an ad hoc profile"
  [[ $(plist "$base.plist" Entitlements:get-task-allow) != true ]] || die "the profile for $bundle is a development profile; make an ad hoc one"
  expires=$(plutil -extract ExpirationDate raw -o - "$base.plist")
  expires_at=$(date -j -u -f '%Y-%m-%dT%H:%M:%SZ' "$expires" +%s) || die "couldn't read the expiry date of the profile for $bundle"
  left=$(( (expires_at - $(date +%s)) / 86400 ))
  (( expires_at > $(date +%s) )) || die "the profile for $bundle expired on ${expires%T*}"
  (( left > 30 )) || echo "::warning::The iOS profile for $bundle expires on ${expires%T*}. Installed copies stop opening then; ship a build with a new profile first."
  note "profile: $(plist "$base.plist" Name), $(plutil -extract ProvisionedDevices raw -o - "$base.plist") devices, until ${expires%T*}"
  cp "$base.mobileprovision" "$target/embedded.mobileprovision"
  # In two steps: some versions of plutil refuse JSON for a file with dates in it, even for a part without any.
  plutil -extract Entitlements xml1 -o "$base.allowed.plist" "$base.plist"
  plutil -convert json -o "$base.allowed.json" "$base.allowed.plist"
  if [[ -n $asked ]]; then
    [[ -f $asked ]] || die "$asked doesn't exist"
    plutil -convert json -o "$base.asked.json" "$asked"
  fi
  node "$here/entitlements.mjs" "$base.allowed.json" "$bundle" ${asked:+"$base.asked.json"} > "$base.entitlements.json"
  plutil -convert xml1 -o "$base.entitlements.plist" "$base.entitlements.json"
}
# A profile's devices, one a line, in order.
devices() { plutil -extract ProvisionedDevices xml1 -o - "$1" | sed -n 's/.*<string>\(.*\)<\/string>.*/\1/p' | sort; }

if [[ -n ${IOS_PROFILE_BASE64:-} ]]; then
  printf '%s' "$IOS_PROFILE_BASE64" | tr -d '\r\n ' | base64 --decode > "$work/app.mobileprovision"
else
  cp "$IOS_PROFILE_PATH" "$work/app.mobileprovision"
fi
prepare "$work/app" "$app" "$entitlements"
bundle=$(plist "$app/Info.plist" CFBundleIdentifier)

# An extension (a widget, a share sheet) is signed with a profile of its own, found by its bundle ID.
extensions=()
while IFS= read -r nested; do extensions+=("$nested"); done < <(find "$app" -name '*.appex' -prune -print | sort)
if (( ${#extensions[@]} )); then
  mkdir "$work/given" "$work/extensions"
  count=0
  if [[ -n ${IOS_EXTENSION_PROFILES_BASE64:-} ]]; then
    for encoded in $IOS_EXTENSION_PROFILES_BASE64; do
      count=$((count + 1))
      printf '%s' "$encoded" | base64 --decode > "$work/given/$count.mobileprovision" || die "extension profile $count isn't base64"
    done
  elif [[ -n ${IOS_EXTENSION_PROFILES_PATH:-} ]]; then
    for path in "$IOS_EXTENSION_PROFILES_PATH"/*.mobileprovision; do
      [[ -f $path ]] || continue
      count=$((count + 1))
      cp "$path" "$work/given/$count.mobileprovision"
    done
  fi
  for i in "${!extensions[@]}"; do
    extension=${extensions[$i]}
    id=$(plist "$extension/Info.plist" CFBundleIdentifier)
    [[ $id == "$bundle".* ]] || die "$(basename "$extension") is $id; an extension's bundle ID has to start with $bundle."
    for key in CFBundleShortVersionString:$VERSION CFBundleVersion:$BUILD; do
      [[ $(plist "$extension/Info.plist" "${key%%:*}") == "${key#*:}" ]] || die "$(basename "$extension") has ${key%%:*} '$(plist "$extension/Info.plist" "${key%%:*}")', expected ${key#*:}, like the app"
    done
    chosen=''
    for (( n = 1; n <= count; n++ )); do
      security cms -D -i "$work/given/$n.mobileprovision" > "$work/given/$n.plist" 2>/dev/null || die "couldn't read extension profile $n"
      allowed=$(plist "$work/given/$n.plist" Entitlements:application-identifier)
      if [[ ${allowed#*.} == "$id" ]]; then chosen=$n; fi
    done
    [[ -n $chosen ]] || die "$(basename "$extension") needs an ad hoc profile for $id; add it to IOS_EXTENSION_PROFILES_BASE64"
    cp "$work/given/$chosen.mobileprovision" "$work/extensions/$i.mobileprovision"
    prepare "$work/extensions/$i" "$extension" ''
    # It may list more devices, as the profiles Xcode makes do. The app's own profile says where the app can be installed.
    listed=$(devices "$work/app.plist")
    missing=$(comm -23 <(printf '%s\n' "$listed") <(devices "$work/extensions/$i.plist"))
    [[ -n $listed && -z $missing ]] || die "the profile for $id leaves out devices that the app's lists; make it again with all of them"
  done
fi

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
identity_for() {
  local count i sha found=''
  count=$(plutil -extract DeveloperCertificates raw -o - "$1")
  for (( i = 0; i < count; i++ )); do
    sha=$(plutil -extract "DeveloperCertificates.$i" raw -o - "$1" | base64 --decode | shasum -a 1 | cut -d' ' -f1 | tr '[:lower:]' '[:upper:]')
    if security find-identity -p codesigning "$keychain" | grep -q "$sha"; then found=$sha; fi
  done
  [[ -n $found ]] || die "the certificate isn't one the profile $(plist "$1" Name) names; make the profile again with this certificate"
  printf '%s' "$found"
}

# Signs what $2 is, with the identity $1.
sign() {
  local identity=$1
  shift
  codesign --force --keychain "$keychain" --sign "$identity" --timestamp=none "$@"
}
identity=$(identity_for "$work/app.plist")
while IFS= read -r nested; do
  sign "$identity" "$nested"
done < <(find "$app" -depth \( -name '*.framework' -o -name '*.dylib' \) -print)
# What's inside is signed before what holds it.
for i in "${!extensions[@]}"; do
  extension_identity=$(identity_for "$work/extensions/$i.plist")
  sign "$extension_identity" --entitlements "$work/extensions/$i.entitlements.plist" --generate-entitlement-der "${extensions[$i]}"
done
sign "$identity" --entitlements "$work/app.entitlements.plist" --generate-entitlement-der "$app"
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
