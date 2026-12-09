import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readdir, readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { extractFile } from '@electron/asar';

const [appPath, architecture] = process.argv.slice(2);
assert.ok(appPath?.endsWith('.app') && ['arm64', 'x64'].includes(architecture), 'Usage: node scripts/check-package.mjs <application.app> <arm64|x64>');
const application = resolve(appPath);
const manifest = JSON.parse(await readFile('package.json', 'utf8'));
const archive = join(application, 'Contents/Resources/app.asar');
const packaged = JSON.parse(extractFile(archive, 'package.json').toString('utf8'));
assert.equal(packaged.name, manifest.name, 'The application package name must match the source manifest.');
assert.equal(packaged.version, manifest.version, 'The packaged version must match the source manifest.');
assert.equal(packaged.license, 'MIT', 'The application manifest must declare the MIT license.');
assert.ok(extractFile(archive, 'LICENSE').equals(await readFile('LICENSE')), 'The application must include the complete project license.');
const version = execFileSync('/usr/libexec/PlistBuddy', ['-c', 'Print :CFBundleShortVersionString', join(application, 'Contents/Info.plist')], { encoding: 'utf8' }).trim();
assert.equal(version, manifest.version, 'The macOS application version must match the source manifest.');
const iconName = execFileSync('/usr/libexec/PlistBuddy', ['-c', 'Print :CFBundleIconFile', join(application, 'Contents/Info.plist')], { encoding: 'utf8' }).trim();
const iconFile = iconName.endsWith('.icns') ? iconName : `${iconName}.icns`;
assert.ok((await readFile(join(application, 'Contents/Resources', iconFile))).equals(await readFile(manifest.build.mac.icon)), 'The macOS application icon must match the selected artwork.');
const binaryArchitectures = execFileSync('/usr/bin/lipo', ['-archs', join(application, 'Contents/MacOS/Agent Git')], { encoding: 'utf8' }).trim().split(/\s+/);
assert.deepEqual(binaryArchitectures, [architecture === 'x64' ? 'x86_64' : 'arm64'], 'The application must contain the requested native architecture.');

let files = 0;
async function verify(directory) {
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) await verify(path);
    else {
      assert.ok(extractFile(archive, path).equals(await readFile(path)), `The packaged file differs from the build: ${path}`);
      files++;
    }
  }
}
await verify('dist');
assert.ok(files > 0, 'The build output is empty.');
console.log(`Verified Agent Git ${version} (${architecture}): ${files} packaged files match the build.`);
