// Works out what an ad hoc build is signed with, and prints it as JSON:
//
//   node scripts/ios/entitlements.mjs <profile entitlements.json> <bundle id> [app entitlements.json]
//
// A profile lists everything the app may ask for, wildcards included, so it can't be
// signed in as it is. The app gets its identity from the profile, and whatever its own
// entitlements file asks for, checked against the profile.
import fs from 'node:fs';

const [profilePath, bundle, appPath] = process.argv.slice(2);
const read = (path) => JSON.parse(fs.readFileSync(path, 'utf8'));
const fail = (message) => { console.error(`error: ${message}`); process.exit(1); };

const allowed = read(profilePath);
const prefix = `${allowed['application-identifier'].split('.')[0]}.`;
const variables = { AppIdentifierPrefix: prefix, TeamIdentifierPrefix: prefix, CFBundleIdentifier: bundle, PRODUCT_BUNDLE_IDENTIFIER: bundle };

/** Fills in Xcode's variables, which it would replace when it signs. */
function resolve(value, key) {
  if (Array.isArray(value)) return value.map((item) => resolve(item, key));
  if (typeof value !== 'string') return value;
  return value.replace(/\$[({]([A-Za-z_]+)(?::[^)}]*)?[)}]/g, (_, name) => variables[name] ?? fail(`${key}: can't fill in $(${name})`));
}

/** Whether the profile allows a value: the same one, one of a list, or one its wildcard covers. */
function allows(rule, value) {
  if (Array.isArray(value)) return value.every((item) => allows(rule, item));
  if (Array.isArray(rule)) return rule.some((item) => allows(item, value));
  if (typeof rule === 'string' && rule.endsWith('*') && typeof value === 'string') return value.startsWith(rule.slice(0, -1));
  return rule === value;
}

const out = { 'application-identifier': `${prefix}${bundle}`, 'get-task-allow': false };
if (allowed['com.apple.developer.team-identifier']) out['com.apple.developer.team-identifier'] = allowed['com.apple.developer.team-identifier'];
for (const [key, asked] of Object.entries(appPath ? read(appPath) : {})) {
  if (key in out) continue;
  if (!(key in allowed)) fail(`the profile doesn't allow ${key}; turn it on for the app ID and make the profile again`);
  // Xcode writes "development" in the file and swaps it when it signs for distribution.
  const value = key === 'aps-environment' ? allowed[key] : resolve(asked, key);
  if (!allows(allowed[key], value)) fail(`the profile doesn't allow ${key} to be ${JSON.stringify(value)}`);
  out[key] = value;
}
console.log(JSON.stringify(out));
