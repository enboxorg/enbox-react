import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

const root = new URL('../../', import.meta.url);
const consumers = ['tests/compatibility/react18/package.json', 'packages/create-dapp/template/package.json'];
const manifests = [
  'package.json',
  'packages/create-dapp/package.json',
  ...consumers,
];
const exactVersion = /^\d+\.\d+\.\d+(?:-[\da-z.-]+)?(?:\+[\da-z.-]+)?$/i;
const caretMajorRange = /^\^([1-9]\d*)\.(\d+)\.(\d+)$/;

function parseStableRelease(version) {
  const match = /^(\d+)\.(\d+)\.(\d+)$/.exec(version);
  return match ? match.slice(1).map(Number) : undefined;
}

function satisfiesPeerBranch(selected, branch) {
  if (selected === branch) return true;
  const range = caretMajorRange.exec(branch);
  const target = parseStableRelease(selected);
  if (!range || !target) return false;
  const [minMajor, minMinor, minPatch] = range.slice(1).map(Number);
  const [major, minor, patch] = target;
  return major === minMajor && (minor > minMinor || (minor === minMinor && patch >= minPatch));
}

for (const path of manifests) {
  test(`${path} keeps direct dependencies pinned`, () => {
    const manifest = JSON.parse(readFileSync(new URL(path, root), 'utf8'));
    for (const section of ['dependencies', 'devDependencies', 'optionalDependencies']) {
      for (const [name, version] of Object.entries(manifest[section] ?? {})) {
        const localSdk = consumers.includes(path)
          && section === 'dependencies' && name === '@enbox/react'
          && version === 'file:../../../.artifacts/enbox-react.tgz';
        assert.ok(localSdk || exactVersion.test(version),
          `${path}: ${section}.${name} must use an exact version (${version}).`);
      }
    }
    for (const [name, versions] of Object.entries(manifest.peerDependencies ?? {})) {
      if (name === 'react') {
        assert.ok(versions.split('||').every((version) => {
          const trimmed = version.trim();
          return exactVersion.test(trimmed) || caretMajorRange.test(trimmed);
        }), `${path}: peerDependencies.${name} must list exact releases or caret ranges (${versions}).`);
      } else {
        assert.ok(exactVersion.test(versions),
          `${path}: peerDependencies.${name} must use an exact version (${versions}).`);
      }
    }
  });
}

test('SDK consumers select supported peer releases', () => {
  const sdk = JSON.parse(readFileSync(new URL('package.json', root), 'utf8'));
  for (const path of consumers) {
    const consumer = JSON.parse(readFileSync(new URL(path, root), 'utf8'));
    for (const [name, releases] of Object.entries(sdk.peerDependencies ?? {})) {
      const selected = consumer.dependencies?.[name] ?? consumer.devDependencies?.[name] ?? consumer.optionalDependencies?.[name];
      if (selected === undefined && sdk.peerDependenciesMeta?.[name]?.optional === true) continue;
      assert.equal(typeof selected, 'string', `${path}: missing peer dependency ${name} (${releases}).`);
      if (name === 'react') {
        assert.ok(releases.split('||').some((release) => satisfiesPeerBranch(selected, release.trim())),
          `${path}: ${name}@${selected} must satisfy ${releases}.`);
      } else {
        assert.equal(selected, releases,
          `${path}: ${name}@${selected} must match exact peer dependency ${releases}.`);
      }
    }
  }
});
