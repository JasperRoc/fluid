// Exercise the shipped updater, rather than a new selector pretending to be an old client.
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import assert from 'node:assert/strict';
import ts from 'typescript';

const root = fileURLToPath(new URL('..', import.meta.url));
const [previous = 'v0.1.2.2.2', directory] = process.argv.slice(2);
const { version } = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
const source = execFileSync('git', ['show', `${previous}:desktop/updater.ts`], { cwd: root, encoding: 'utf8' });
const file = path.join(root, '.build', 'desktop', `.update-compat-${crypto.randomUUID()}.mjs`);
const versionFile = file.replace('.mjs', '-version.mjs');
const repository = 'https://github.com/JasperRoc/fluid';
try {
  const compilerOptions = { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext };
  let shippedSource = source;
  if (source.includes('../src/version.js')) {
    const versionSource = execFileSync('git', ['show', `${previous}:src/version.ts`], { cwd: root, encoding: 'utf8' });
    fs.writeFileSync(versionFile, ts.transpileModule(versionSource, { compilerOptions }).outputText);
    shippedSource = source.replaceAll('../src/version.js', `./${path.basename(versionFile)}`);
  }
  fs.writeFileSync(file, ts.transpileModule(shippedSource, { compilerOptions }).outputText);
  const { selectRelease, DesktopUpdater } = await import(pathToFileURL(file).href);
  const assets = ['mac-arm64.zip', 'mac-x64.zip', 'win-x64.exe'].map(suffix => {
    const name = `fluid-${version}-${suffix}`, bytes = directory ? fs.readFileSync(path.join(directory, name)) : Buffer.from('compatibility fixture');
    return { name, size: bytes.length, digest: `sha256:${crypto.createHash('sha256').update(bytes).digest('hex')}`,
      browser_download_url: `${repository}/releases/download/v${version}/${name}` };
  });
  const release = { tag_name: `v${version}`, prerelease: true, assets };
  for (const [platform, arch] of [['darwin', 'arm64'], ['darwin', 'x64'], ['win32', 'x64']]) {
    const selected = selectRelease([release], previous.replace(/^v/, ''), platform, arch);
    assert.equal(selected?.version, version, `${previous} cannot discover v${version} for ${platform}/${arch}`);
    console.log(`${previous} → v${version} (${platform}/${arch}): shipped updater selected the verified package.`);
  }
  const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'fluid-update-compat-'));
  try {
    const updater = new DesktopUpdater({ root: temporary, current: previous.replace(/^v/, ''), platform: 'win32', arch: 'x64', fetchImpl: async (url, options) => {
      if (url.startsWith('https://api.github.com/')) return Response.json([release]);
      const asset = assets.find(asset => asset.browser_download_url === url);
      assert.ok(asset, 'Only verified release assets can be downloaded.');
      const bytes = directory ? fs.readFileSync(path.join(directory, asset.name)) : Buffer.from('compatibility fixture');
      const range = /^bytes=(\d+)-(\d+)$/.exec(options?.headers?.Range || '');
      return range ? new Response(bytes.subarray(Number(range[1]), Number(range[2]) + 1), { status: 206,
        headers: { 'content-range': `bytes ${range[1]}-${range[2]}/${bytes.length}` } }) : new Response(bytes);
    } });
    assert.equal((await updater.check()).phase, 'available');
    await updater.download();
    assert.equal(updater.snapshot().phase, 'ready');
    assert.equal(updater.takeNativeUpdate().version, version);
    await updater.verifiedWindowsInstaller();
    console.log(`${previous} → v${version}: shipped updater downloaded and SHA-256 verified the installer without installing it.`);
  } finally { fs.rmSync(temporary, { recursive: true, force: true }); }
} finally {
  fs.rmSync(file, { force: true });
  fs.rmSync(versionFile, { force: true });
}
