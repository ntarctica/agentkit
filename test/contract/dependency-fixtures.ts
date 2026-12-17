// Manifests and lockfiles in the exact shapes a dependency-only change may take, for the dependency risk tests.
import { createHash } from 'node:crypto';

type Json = Record<string, unknown>;

export const json = (v: unknown) => `${JSON.stringify(v, null, 2)}\n`;

export const PKG = {
  name: 'shop',
  version: '1.0.0',
  scripts: { test: 'node --test' },
  dependencies: { leftpad: '^1.0.0', express: '^4.18.0' },
  devDependencies: { typescript: '^5.0.0' },
};
export const pkg = (over: Json = {}) => json({ ...PKG, ...over });
export const BUMP = pkg({ dependencies: { leftpad: '^1.1.0', express: '^4.18.0' } });

export const REGISTRY = 'https://registry.npmjs.org';
export const sri = (name: string, version: string) => `sha512-${createHash('sha512').update(`${name}@${version}`).digest('base64')}`;
export const entry = (name: string, version: string, over: Json = {}): Json => ({
  version,
  resolved: `${REGISTRY}/${name}/-/${name.slice(name.lastIndexOf('/') + 1)}-${version}.tgz`,
  integrity: sri(name, version),
  ...over,
});
// The root entry "" carries the dependency fields of package.json.
export const rootEntry = (manifest: string): Json => {
  const { name, version, dependencies, devDependencies, workspaces } = JSON.parse(manifest);
  return { name, version, ...(workspaces ? { workspaces } : {}), dependencies, devDependencies };
};
export const lock = (packages: Json = {}, manifest = pkg()) =>
  json({
    name: 'shop',
    version: '1.0.0',
    lockfileVersion: 3,
    requires: true,
    packages: {
      '': rootEntry(manifest),
      'node_modules/express': entry('express', '4.18.0'),
      'node_modules/leftpad': entry('leftpad', '1.0.0'),
      ...packages,
    },
  });
export const LOCK = lock();
export const LOCK_BUMP = lock({ 'node_modules/leftpad': entry('leftpad', '1.1.0') }, BUMP);
// A refresh within the declared ranges: the root entry does not change.
export const LOCK_REFRESH = lock({ 'node_modules/leftpad': entry('leftpad', '1.0.1') });

export const CRATES = 'registry+https://github.com/rust-lang/crates.io-index';
export const checksum = (name: string, version: string) => createHash('sha256').update(`${name}@${version}`).digest('hex');
// [name, version, source]: a package with a source gets its checksum.
export const cargoLock = (pkgs: Array<[string, string, string?]>) =>
  `version = 3\n${pkgs
    .map(
      ([name, version, source]) =>
        `\n[[package]]\nname = "${name}"\nversion = "${version}"\n${source ? `source = "${source}"\nchecksum = "${checksum(name, version)}"\n` : ''}`,
    )
    .join('')}`;
export const CARGO_LOCK = cargoLock([
  ['shop', '0.1.0'],
  ['serde', '1.0.100', CRATES],
  ['libc', '0.2.100', CRATES],
]);
