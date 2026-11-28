import assert from 'node:assert/strict';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { setup } from '../../scripts/setup.mjs';

function checkout({ hookPath, results = {}, ...options } = {}) {
  const calls = [];
  const messages = [];
  const errors = [];
  const exitCode = setup({
    nodeVersion: '24.0.0',
    platform: 'linux',
    packageManager: 'pnpm@12.23.0',
    log: (message) => messages.push(message),
    error: (message) => errors.push(message),
    ...options,
    run(command, args, spawnOptions) {
      const pnpm = command === 'pnpm' || command === 'cmd.exe';
      const effectiveArgs = command === 'cmd.exe' ? args.slice(4) : args;
      const operation = pnpm
        ? effectiveArgs.join(' ')
        : `git ${effectiveArgs.join(' ')}`;
      calls.push({ command, args, options: spawnOptions, operation });
      if (Object.hasOwn(results, operation)) return results[operation];
      if (operation === '--version') return { status: 0, stdout: '12.23.0\n' };
      if (operation === 'git config --get core.hooksPath')
        return hookPath === undefined
          ? { status: 1, stdout: '' }
          : { status: 0, stdout: `${hookPath}\n` };
      return { status: 0 };
    },
  });
  return { calls, messages, errors, exitCode };
}

test('setup installs development dependencies before enabling the hook and running checks', () => {
  for (const platform of ['linux', 'win32']) {
    for (const hookPath of [undefined, '.githooks']) {
      const result = checkout({ platform, hookPath });
      assert.equal(result.exitCode, 0);
      assert.deepEqual(
        result.calls.slice(-3).map((call) => call.operation),
        [
          'ci --prod=false',
          'git config --local core.hooksPath .githooks',
          'run check',
        ],
      );
      for (const call of result.calls) {
        assert.equal(
          call.options.cwd,
          fileURLToPath(new URL('../../', import.meta.url)),
        );
        if (platform === 'win32' && call.command !== 'git') {
          assert.equal(call.command, 'cmd.exe');
          assert.deepEqual(call.args.slice(0, 4), [
            '/d',
            '/s',
            '/c',
            'pnpm.cmd',
          ]);
        }
      }
      assert.deepEqual(result.errors, []);
      assert.match(result.messages.at(-1), /Setup complete/);
    }
  }
});

test('setup rejects unsupported Node before invoking external tools', () => {
  const result = checkout({ nodeVersion: '23.0.0' });
  assert.equal(result.exitCode, 2);
  assert.deepEqual(result.calls, []);
  assert.match(result.errors[0], /Node.js 22, 24, or 26/);
});

test('setup leaves the checkout untouched when prerequisites or hook configuration fail', () => {
  for (const options of [
    {
      results: {
        'git --version': { status: null, error: new Error('ENOENT') },
      },
    },
    { results: { '--version': { status: null, error: new Error('ENOENT') } } },
    { results: { '--version': { status: 0, stdout: '12.22.0\n' } } },
    { results: { 'git config --get core.hooksPath': { status: 128 } } },
    { hookPath: 'custom-hooks' },
  ]) {
    const result = checkout(options);
    assert.notEqual(result.exitCode, 0);
    assert.ok(result.errors.length);
    assert.ok(
      result.calls.every(
        (call) => !/^(ci |run check|git config --local)/.test(call.operation),
      ),
    );
    assert.ok(
      !result.messages.some((message) => /Setup complete/.test(message)),
    );
  }
});

test('failed installation never configures the hook or runs checks', () => {
  for (const failure of [
    { status: 7 },
    { status: null, error: new Error('spawn failed') },
    { status: null, signal: 'SIGTERM' },
  ]) {
    const result = checkout({ results: { 'ci --prod=false': failure } });
    assert.equal(result.exitCode, failure.status ?? 1);
    assert.equal(result.calls.at(-1).operation, 'ci --prod=false');
    assert.match(
      result.errors[0],
      /hook configuration and checks were not run/,
    );
  }
});

test('hook failure reports installed dependencies and leaves checks pending', () => {
  const result = checkout({
    results: { 'git config --local core.hooksPath .githooks': { status: 128 } },
  });
  assert.equal(result.exitCode, 128);
  assert.ok(result.calls.some((call) => call.operation === 'ci --prod=false'));
  assert.ok(!result.calls.some((call) => call.operation === 'run check'));
  assert.match(result.errors[0], /Dependencies installed.*checks were not run/);
});

test('check failure preserves its exit code and reports completed preparation', () => {
  const result = checkout({ results: { 'run check': { status: 5 } } });
  assert.equal(result.exitCode, 5);
  assert.match(
    result.errors[0],
    /Dependencies installed and hook configured, but checks failed/,
  );
  assert.ok(!result.messages.some((message) => /Setup complete/.test(message)));
});
