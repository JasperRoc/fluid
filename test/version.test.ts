import test from 'node:test';
import assert from 'node:assert/strict';
import { compareVersions, nativeVersion, parseVersion } from '../src/version.js';

test('numeric versions have no fixed component count and do not lose integer precision', () => {
  for (const [left, right] of [
    ['0.1.2.2', '0.1.2.1'], ['0.1.2.10', '0.1.2.9'], ['0.1.2.2.1', '0.1.2.2'],
    ['0.1.2.2.0.1', '0.1.2.2.0.0.99'], ['0.1.2.3', '0.1.2.2.3'], ['0.1.3', '0.1.2.999'],
    ['9007199254740993.0', '9007199254740992.0'],
  ]) {
    assert.equal(compareVersions(left, right), 1, `${left} > ${right}`);
    assert.equal(compareVersions(right, left), -1);
  }
  for (const [left, right] of [['0.1.2', '0.1.2.0.0'], ['V1.02', '1.2.0'], ['1', '1.0.0']]) assert.equal(compareVersions(left, right), 0);
});

test('prerelease identifiers use numeric and lexical precedence while build metadata does not order releases', () => {
  const versions = ['1.0.0-alpha', '1.0.0-alpha.1', '1.0.0-alpha.beta', '1.0.0-beta', '1.0.0-beta.2', '1.0.0-beta.11', '1.0.0-rc.1', '1.0.0'];
  assert.deepEqual([...versions].reverse().sort(compareVersions), versions);
  assert.equal(compareVersions('0.1.2.2-rc.10', '0.1.2.2-rc.2'), 1);
  assert.equal(compareVersions('0.1.2.2-rc.01', '0.1.2.2-rc.1'), 0);
  assert.equal(compareVersions('0.1.2.2+build.7', '0.1.2.2+build.99'), 0);
  assert.equal(compareVersions('0.1.2.2-beta+build.7', '0.1.2.2-beta'), 0);
});

test('invalid versions cannot become release paths or version identifiers', () => {
  for (const value of ['', 'v', '1..2', '1.2.', '1.2-', '1.2-rc..1', '1.2+', '1.2+build..1', '../1.2', '1.2/evil', '1.2?x', ' 1.2', '1.2\n', null, 12]) {
    assert.equal(parseVersion(value), null, String(value));
    assert.throws(() => compareVersions(value, '1.2'), /Invalid release version/);
  }
});

test('native package versions adapt public versions only at the package format boundary', () => {
  assert.equal(nativeVersion('0.1.2.2'), '0.1.2+2');
  assert.equal(nativeVersion('0.1.2.2.1-rc.2+build.7'), '0.1.2-rc.2+2.1.build.7');
  assert.equal(nativeVersion('1.2.3-beta.2+build.7'), '1.2.3-beta.2+build.7');
  assert.equal(nativeVersion('v1.2'), '1.2.0');
});
