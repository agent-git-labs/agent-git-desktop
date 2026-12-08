/** The hook lives in the npm process only; ordinary Node children do not inherit it. */
export function npmLauncherSource(npmCli: string, aliasRoot: string): string {
  return String.raw`'use strict';
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const childProcess = require('node:child_process');
const npmCli = ${JSON.stringify(npmCli)};
const aliasRoot = ${JSON.stringify(aliasRoot)};
const shimDirectory = __dirname;

function compatibleDirectory(directory) {
  if (!directory.includes(path.delimiter)) return directory;
  const target = fs.realpathSync(directory);
  const alias = path.join(aliasRoot, crypto.createHash('sha256').update(target).digest('hex'));
  try { fs.symlinkSync(target, alias, process.platform === 'win32' ? 'junction' : 'dir'); }
  catch (error) { if (error.code !== 'EEXIST') throw error; }
  if (!fs.lstatSync(alias).isSymbolicLink() || fs.realpathSync(alias) !== target) {
    throw new Error('The npm compatibility path belongs to another location: ' + alias);
  }
  return alias;
}

function ancestorBins(directory, compatible) {
  const bins = [];
  let current = path.resolve(directory);
  for (;;) {
    bins.push(path.join(compatible ? compatibleDirectory(current) : current, 'node_modules', '.bin'));
    const parent = path.dirname(current);
    if (parent === current) return bins;
    current = parent;
  }
}

const spawn = childProcess.spawn;
childProcess.spawn = function (command, args, options) {
  const env = options && options.env;
  if (Array.isArray(args) && options && typeof options.cwd === 'string' && env &&
      env.npm_lifecycle_event && env.npm_lifecycle_script &&
      env.npm_package_json === path.resolve(options.cwd, 'package.json')) {
    const nextEnv = { ...env };
    const original = ancestorBins(options.cwd, false).join(path.delimiter) + path.delimiter;
    const compatible = ancestorBins(options.cwd, true).join(path.delimiter);
    let repaired = false;
    for (const name of Object.keys(nextEnv).filter(name => /^path$/i.test(name))) {
      const value = nextEnv[name];
      if (typeof value !== 'string') continue;
      const index = value.indexOf(original);
      if (index < 0 || (index > 0 && value[index - 1] !== path.delimiter)) continue;
      nextEnv[name] = value.slice(0, index) + compatible + path.delimiter +
        shimDirectory + path.delimiter + value.slice(index + original.length);
      repaired = true;
    }
    if (repaired) {
      nextEnv.npm_execpath = __filename;
      options = { ...options, env: nextEnv };
    }
  }
  return spawn.call(this, command, args, options);
};

// Load npm after installing the hook: npm captures child_process.spawn on import.
require(npmCli);
`;
}
