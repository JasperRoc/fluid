// Preload only in the CLI subprocess. Run a real child for the official client
// boundary so device prompts, stdio, exit status and cleanup work on Windows too.
import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';

const mode = process.env.FLUID_TEST_LOGIN;
if (mode && !process.env.FLUID_TEST_LOGIN_CHILD) {
  const spawn = childProcess.spawn;
  childProcess.spawn = (executable, args, options) => {
    assert.equal(executable, process.execPath);
    return spawn(executable, [fileURLToPath(import.meta.url), ...args], {
      ...options, env: { ...options.env, FLUID_TEST_LOGIN_CHILD: '1' },
    });
  };
  syncBuiltinESMExports();
} else if (mode) {
  const args = process.argv.slice(2);
  const auth = path.join(process.env.CODEX_HOME, 'auth.json');
  const tokens = { access_token: 'PRIVATE_NEW', account_id: mode === 'different' ? 'other' : 'same' };
  if (args[0] === 'app-server') {
    assert.equal(process.env.OPENAI_API_KEY, undefined);
    assert.equal(JSON.parse(fs.readFileSync(auth, 'utf8')).tokens.account_id, 'same');
    for await (const line of createInterface({ input: process.stdin })) {
      const { id, method, params } = JSON.parse(line);
      if (method === 'initialized') continue;
      if (method !== 'initialize') {
        assert.equal(method, 'account/read');
        assert.deepEqual(params, { refreshToken: true });
        fs.writeFileSync(auth, JSON.stringify({ tokens }));
      }
      console.log(JSON.stringify({ id, result: {} }));
    }
  } else if (args[0] === 'auth') {
    assert.deepEqual(args, ['auth', 'login', '--claudeai']);
    assert.equal(process.env.ANTHROPIC_API_KEY, undefined);
    if (mode === 'failure') process.exitCode = 1;
    else fs.writeFileSync(path.join(process.env.CLAUDE_CONFIG_DIR, '.credentials.json'),
      JSON.stringify({ claudeAiOauth: { accessToken: 'PRIVATE_NEW', scopes: ['user:inference', 'user:profile'] } }));
  } else {
    assert.deepEqual(args, ['-c', 'cli_auth_credentials_store="file"', 'login', '--device-auth']);
    assert.equal(process.env.OPENAI_API_KEY, undefined);
    assert.ok(path.basename(process.env.CODEX_HOME).startsWith('.reauth-'));
    console.error('PRIVATE_MESSAGE https://auth.openai.com/codex/device TEST-1234');
    fs.writeFileSync(auth, JSON.stringify({ tokens }));
  }
}
