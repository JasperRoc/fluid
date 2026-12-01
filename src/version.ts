// Public versions can have any number of numeric components; package formats
// that require SemVer use nativeVersion at the build boundary.
export function parseVersion(value: unknown) {
  if (typeof value !== 'string') return null;
  const match = /^[vV]?(\d+(?:\.\d+)*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/.exec(value);
  return match?.[0] === value ? { numbers: match[1].split('.'), prerelease: match[2]?.split('.') || [], build: match[3] || '' } : null;
}

function numeric(a: string, b: string) {
  const left = BigInt(a), right = BigInt(b);
  return left < right ? -1 : left > right ? 1 : 0;
}

export function compareVersions(a: string, b: string) {
  const left = parseVersion(a), right = parseVersion(b);
  if (!left || !right) throw new Error('Invalid release version.');
  for (let n = 0; n < Math.max(left.numbers.length, right.numbers.length); n++) {
    const difference = numeric(left.numbers[n] || '0', right.numbers[n] || '0');
    if (difference) return difference;
  }
  if (!left.prerelease.length || !right.prerelease.length) return left.prerelease.length ? -1 : right.prerelease.length ? 1 : 0;
  for (let n = 0; n < Math.max(left.prerelease.length, right.prerelease.length); n++) {
    const a = left.prerelease[n], b = right.prerelease[n];
    if (a === undefined || b === undefined) return a === undefined ? -1 : 1;
    if (a === b) continue;
    const aNumber = /^\d+$/.test(a), bNumber = /^\d+$/.test(b);
    const difference = aNumber && bNumber ? numeric(a, b) : aNumber !== bNumber ? aNumber ? -1 : 1 : a < b ? -1 : 1;
    if (difference) return difference;
  }
  return 0;
}

export function nativeVersion(value: string) {
  const parsed = parseVersion(value);
  if (!parsed) throw new Error('Invalid release version.');
  const core = [...parsed.numbers.slice(0, 3), '0', '0'].slice(0, 3).map(value => BigInt(value).toString()).join('.');
  const build = [...parsed.numbers.slice(3), parsed.build].filter(Boolean).join('.');
  return core + (parsed.prerelease.length ? '-' + parsed.prerelease.join('.') : '') + (build ? '+' + build : '');
}
