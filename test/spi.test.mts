import type { TestContext } from 'node:test';
import { field, json, textField } from './json.mts';
import type { Machine } from '../src/wiring/contracts.ts';

interface SpiFixture {
  base: string; configHome: string; spiHome: string; tree: string; runs: string; grants: string; binDir: string;
  machine: Machine;
  writeSettings(yaml: string): Promise<void>;
  registerProvider(contract: string, id: string, descriptor: object): Promise<void>;
  writeExecScript(name: string, body: string): Promise<string>;
}
interface Started { id: string; status: string }
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { resolveHarnessChain } from '../src/agent/index.ts';
import { compilePlan } from '../src/plan/compiler.ts';
import { planReport } from '../src/plan/report.ts';
import { checkRun } from '../src/run/checks.ts';
import { runWorkloads } from '../src/run/runtime.ts';
import { downRun } from '../src/run/supervisor.ts';
import {
  contractBindEnvName, parseSemver, resolveSingletonProvider, satisfiesSemver,
} from '../src/spi/container.ts';
import {
  discoverHarnesses, enforceCommandPolicy, enforceNetworkPolicy, handleContextProviderRequest,
  invokeSpiAgent, listInvocationTargets, publishRunNotification, resolveRunSecrets,
  resolveVoiceDirectives, sanitizeForAi, spiStatusReport,
} from '../src/spi/contracts.ts';
import { checkTrust, enrollTrust, reviewTrust } from '../src/trust/index.ts';
import { readSettings } from '../src/wiring/settings.ts';

const project = fileURLToPath(new URL('../', import.meta.url));
const launcher = join(project, 'bin', 'sbx.ts');
const settingsHead = 'apiVersion: sbx.config/v1alpha1\n';

async function makeSpiFixture(t: TestContext): Promise<SpiFixture> {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'sbx-spi-test-')));
  t.after(() => rm(base, { recursive: true, force: true }));
  const configHome = join(base, 'config');
  const spiHome = join(configHome, 'harness-spi');
  const tree = join(base, 'tree');
  const runs = join(base, 'runs');
  const grants = join(base, 'grants');
  const binDir = join(base, 'bin');
  for (const dir of [join(configHome, 'sbx'), spiHome, tree, runs, grants, binDir]) {
    await mkdir(dir, { recursive: true, mode: 0o700 });
  }
  const writeSettings = (yaml: string) => writeFile(join(configHome, 'sbx', 'config.yaml'), settingsHead + yaml);
  const registerProvider = async (contract: string, id: string, descriptor: object) => {
    const dir = join(spiHome, 'contracts', contract, 'providers');
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, `${id}.json`), JSON.stringify({ id, contract, ...descriptor }, null, 2));
  };
  const writeExecScript = async (name: string, body: string) => {
    const scriptPath = join(binDir, name);
    await writeFile(scriptPath, `#!${process.execPath}\n${body}\n`, { mode: 0o755 });
    await chmod(scriptPath, 0o755);
    return scriptPath;
  };
  return {
    base,
    configHome,
    spiHome,
    tree,
    runs,
    grants,
    binDir,
    machine: { configHome, spiHome, env: {} },
    writeSettings,
    registerProvider,
    writeExecScript,
  };
}

void test('SPI container resolves SemVer epochs, HARNESS_SPI_BIND_* overrides, bindings.json, and priority', async (t) => {
  assert.deepEqual(parseSemver('1.2.3'), { major: 1, minor: 2, patch: 3, pre: [] });
  assert.equal(satisfiesSemver('1.4.0', '^1.0.0'), true);
  assert.equal(satisfiesSemver('2.0.0', '^1.0.0'), false);
  assert.equal(satisfiesSemver('0.1.5', '^0.1.0'), true);
  assert.equal(satisfiesSemver('0.2.0', '^0.1.0'), false);
  assert.equal(contractBindEnvName('harness-discovery@1'), 'HARNESS_SPI_BIND_HARNESS_DISCOVERY_V1');
  assert.equal(contractBindEnvName('agent-invocation@0.1'), 'HARNESS_SPI_BIND_AGENT_INVOCATION_V0_1');

  const f = await makeSpiFixture(t);
  await f.registerProvider('harness-discovery@1', 'low', {
    contractVersion: '1.0.0',
    priority: 10,
    features: ['detect'],
    static: { detectedIds: ['codex'], harnesses: { codex: { detected: true } } },
  });
  await f.registerProvider('harness-discovery@1', 'high', {
    contractVersion: '1.1.0',
    priority: 90,
    features: ['detect'],
    static: { detectedIds: ['claude'], harnesses: { claude: { detected: true } } },
  });

  // Auto-priority selects `high`
  const auto = await resolveSingletonProvider(f.spiHome, 'harness-discovery@1', {
    env: {},
    contractRange: '^1.0.0',
    requiredFeatures: ['detect'],
  });
  assert.equal(auto.tier, 'auto-priority');
  assert.equal(auto.provider?.descriptor.id, 'high');

  // bindings.json selects `low`
  await writeFile(join(f.spiHome, 'bindings.json'), JSON.stringify({
    contracts: { 'harness-discovery@1': 'low' },
  }));
  const bound = await resolveSingletonProvider(f.spiHome, 'harness-discovery@1', {
    env: {},
    contractRange: '^1.0.0',
    requiredFeatures: ['detect'],
  });
  assert.equal(bound.tier, 'user-binding');
  assert.equal(bound.provider?.descriptor.id, 'low');

  // HARNESS_SPI_BIND_* overrides bindings.json and supports `off`
  const envOff = await resolveSingletonProvider(f.spiHome, 'harness-discovery@1', {
    env: { HARNESS_SPI_BIND_HARNESS_DISCOVERY_V1: 'off' },
    contractRange: '^1.0.0',
  });
  assert.equal(envOff.tier, 'env');
  assert.equal(envOff.provider, null);

  // Shared repo settings cannot configure `spi`
  await mkdir(join(f.tree, '.sbx'), { recursive: true });
  await writeFile(join(f.tree, '.sbx', 'config.yaml'), settingsHead + 'spi:\n  secrets: true\n');
  await assert.rejects(
    readSettings({ root: f.tree, configHome: f.configHome }),
    { code: 'SETTINGS_SCOPE', location: { file: '.sbx/config.yaml', line: 2, column: 1 } },
  );
});

void test('1 & 2: harness-discovery@1, harness-catalog@1, and agent-invocation@0.1 resolve and invoke harnesses', async (t) => {
  const f = await makeSpiFixture(t);

  // Zero-provider fallback is fail-open
  const empty = await discoverHarnesses({ root: f.tree, machine: f.machine });
  assert.equal(empty.ok, false);
  assert.deepEqual(empty.detectedIds, []);

  // State-backed harness-discovery@1 + collection harness-catalog@1 (with error isolation)
  const hdStateDir = join(f.base, 'hd-state');
  await mkdir(join(hdStateDir, 'harnesses'), { recursive: true });
  await writeFile(join(hdStateDir, 'registry.json'), JSON.stringify({
    detectedHarnesses: ['claude', 'codex'],
  }));
  await writeFile(join(hdStateDir, 'harnesses', 'claude.json'), JSON.stringify({
    id: 'claude',
    displayName: 'Claude Code',
    detected: true,
  }));
  await writeFile(join(hdStateDir, 'harnesses', 'codex.json'), JSON.stringify({
    id: 'codex',
    displayName: 'OpenAI Codex',
    detected: true,
  }));

  await f.registerProvider('harness-discovery@1', 'harness-detection', {
    contractVersion: '1.0.0',
    priority: 100,
    features: ['detect'],
    state: {
      registryFile: join(hdStateDir, 'registry.json'),
      harnessesDir: join(hdStateDir, 'harnesses'),
    },
  });

  // One valid catalog contributor + one broken exec contributor to verify error isolation
  await f.registerProvider('harness-catalog@1', 'extra-harnesses', {
    contractVersion: '1.0.0',
    priority: 50,
    features: ['list-definitions'],
    static: {
      definitions: [
        { id: 'antigravity', name: 'Google Antigravity', binaries: ['agy'] },
        { id: 'antigravity', name: 'Duplicate' },
      ],
    },
  });
  await f.registerProvider('harness-catalog@1', 'broken-contributor', {
    contractVersion: '1.0.0',
    priority: 10,
    features: ['list-definitions'],
    exec: { command: join(f.binDir, 'does-not-exist') },
  });

  const discovered = await discoverHarnesses({ root: f.tree, machine: f.machine });
  assert.equal(discovered.ok, true);
  assert.equal(discovered.catalogDefinitions.length, 1);
  assert.equal(discovered.provider, 'harness-detection');
  assert.deepEqual(discovered.detectedIds, ['claude', 'codex']);
  assert.equal(discovered.harnesses['claude']?.['displayName'], 'Claude Code');
  assert.equal(discovered.harnesses['antigravity']?.['displayName'], 'Google Antigravity');

  // Register an NDJSON `agent-invocation@0.1` exec provider
  const routerBin = await f.writeExecScript('fake-router.js', `
    const fs = require('node:fs');
    const req = JSON.parse(fs.readFileSync(0, 'utf8').trim());
    if (req.op === 'list-targets') {
      process.stdout.write(JSON.stringify({
        spi: '0.2', id: req.id, ok: true, provider: 'fake-router',
        result: { defaultTarget: 'claude', targets: ['claude', 'codex'].map(id => ({ id, harness: id, status: 'ready' })) }
      }) + '\\n');
    } else if (req.op === 'invoke-turn') {
      process.stdout.write(JSON.stringify({
        spi: '0.2', id: req.id, ok: true, provider: 'fake-router',
        result: { ok: true, target: req.params.target, output: 'SPI_REPLY:' + req.params.target }
      }) + '\\n');
    }
  `);

  await f.registerProvider('agent-invocation@0.1', 'fake-router', {
    contractVersion: '0.1.0',
    priority: 100,
    features: ['list-targets', 'invoke-turn'],
    exec: { command: routerBin },
  });

  const targets = await listInvocationTargets({ root: f.tree, machine: f.machine });
  assert.equal(targets.ok, true);
  assert.equal(targets.defaultTarget, 'claude');

  const chain = await resolveHarnessChain(f.tree, f.machine, { harnessOrFirstAvailable: 'missing,codex' });
  assert.equal(chain.candidates.length, 2);
  assert.equal(chain.candidates[0]?.available, false);
  assert.ok(chain.candidates[1]?.available);
  assert.equal(chain.candidates[1].gateway.type, 'spi');

  const reply = await invokeSpiAgent({ target: 'codex', prompt: 'hello', root: f.tree, machine: f.machine });
  assert.equal(reply.text, 'SPI_REPLY:codex');

  assert.equal(chain.candidates[1].binding, targets.binding);
  // Provider binary inside checkout tree MUST be refused
  const unsafePath = join(f.tree, 'evil-router.js');
  await writeFile(unsafePath, `#!${process.execPath}\nprocess.exit(0);\n`, { mode: 0o755 });
  await f.registerProvider('agent-invocation@0.1', 'evil-router', {
    contractVersion: '0.1.0',
    priority: 999,
    features: ['list-targets', 'invoke-turn'],
    exec: { command: unsafePath },
  });
  await assert.rejects(
    invokeSpiAgent({ binding: targets.binding, target: 'codex', prompt: 'hello', root: f.tree, machine: f.machine }),
    { code: 'AGENT_UNAVAILABLE' },
  );
  await assert.rejects(
    invokeSpiAgent({ target: 'codex', prompt: 'hello', root: f.tree, machine: f.machine }),
    { code: 'AGENT_ERROR' },
  );
});

void test('3: dlp-sanitizer@0.1 enforces built-in scrubbing and fail-closed egress DLP pipelines', async (t) => {
  const f = await makeSpiFixture(t);

  // Built-in baseline always scrubs inventory literals and sensitive keys even when spi.dlp is false
  const scrubbed = await sanitizeForAi({
    apiToken: 'super-secret-token',
    workloads: [{ id: 'api', environment: [{ key: 'DB_URL', value: 'postgres://user:pw@db/app' }] }],
  }, { root: f.tree, machine: f.machine, scrubInventoryEnv: true });
  assert.equal(field(scrubbed,'apiToken'), '[redacted]');
  assert.equal(field(scrubbed,'workloads',0,'environment',0,'value'), '[redacted]');

  // When spi.dlp: true with zero providers -> fail-closed DLP_UNAVAILABLE
  await f.writeSettings('spi:\n  dlp: true\n');
  await assert.rejects(
    sanitizeForAi({ note: 'hello' }, { root: f.tree, machine: f.machine }),
    { code: 'DLP_UNAVAILABLE' },
  );

  // Register DLP pipeline provider that denies "FORBIDDEN_MARKER" and masks "CUSTOM_PII"
  const dlpBin = await f.writeExecScript('fake-dlp.js', `
    const fs = require('node:fs');
    const req = JSON.parse(fs.readFileSync(0, 'utf8').trim());
    const text = JSON.stringify(req.params.payload);
    if (req.op === 'scan-payload') {
      const deny = text.includes('FORBIDDEN_MARKER');
      process.stdout.write(JSON.stringify({
        spi: '0.2', id: req.id, ok: true, provider: 'corp-dlp',
        result: { decision: deny ? 'deny' : 'allow', clean: !deny, findings: [], findingCount: 0 }
      }) + '\\n');
    } else if (req.op === 'redact-payload') {
      const cleaned = JSON.parse(text.replaceAll('CUSTOM_PII', '[corp-redacted]'));
      process.stdout.write(JSON.stringify({
        spi: '0.2', id: req.id, ok: true, provider: 'corp-dlp',
        result: { redactedPayload: cleaned, clean: true, changed: true, findings: [], findingCount: 0 }
      }) + '\\n');
    }
  `);
  await f.registerProvider('dlp-sanitizer@0.1', 'corp-dlp', {
    contractVersion: '0.1.0',
    priority: 100,
    features: ['scan-payload', 'redact-payload'],
    exec: { command: dlpBin },
  });

  await assert.rejects(
    sanitizeForAi({ note: 'contains FORBIDDEN_MARKER here' }, { root: f.tree, machine: f.machine }),
    { code: 'DLP_DENIED' },
  );

  const allowed = await sanitizeForAi({ note: 'hello CUSTOM_PII world' }, { root: f.tree, machine: f.machine });
  assert.equal(field(allowed,'note'), 'hello [corp-redacted] world');
});

void test('4 & 5 & 6: secret-provider@0.1, policy-guard@1, agent-messaging@1, and context-provider@1 work end-to-end', async (t) => {
  const f = await makeSpiFixture(t);
  const secretLiteral = 'live-vault-secret-998877';
  const msgLog = join(f.base, 'messages.jsonl');

  await writeFile(join(f.tree, 'serve.cjs'), `
    const http = require('node:http');
    const port = Number(process.argv[2]);
    const hasSecret = process.env.VAULT_KEY === ${JSON.stringify(secretLiteral)};
    console.log('booting with ' + process.env.VAULT_KEY);
    http.createServer((req, res) => {
      res.end(hasSecret ? 'secret-verified' : 'missing-secret');
    }).listen(port, '127.0.0.1');
  `);

  const overlay = {
    apiVersion: 'sandbox/v1alpha2',
    source: { kind: 'overlay' },
    services: {
      app: {
        run: 'native',
        endpoint: { port: 'auto' },
        argv: [process.execPath, 'serve.cjs', '${services.app.hostPort}'],
        addEnv: {
          VAULT_KEY: '${secrets.VAULT_KEY}',
        },
        probe: {
          kind: 'http',
          url: '${services.app.origin}/ready',
          timeoutMs: 2_500,
        },
        check: {
          ping: {
            url: '${services.app.origin}/',
            status: 200,
            bodyIncludes: 'secret-verified',
          },
        },
      },
    },
  };
  await writeFile(join(f.tree, 'sandbox.yaml'), JSON.stringify(overlay, null, 2));

  // Plan & redacted report contain only the reference, never the secret value
  const compiled = await compilePlan({ tree: f.tree });
  const report = planReport(compiled, true);
  assert.equal(JSON.stringify(report).includes(secretLiteral), false);
  assert.deepEqual(
    compiled.workloads[0]?.environment.find((e) => e.key === 'VAULT_KEY')?.value,
    {
      kind: 'reference',
      path: 'secrets.VAULT_KEY',
      namespace: 'secrets',
      target: undefined,
      field: 'VAULT_KEY',
      phase: 'secret',
      type: 'string',
      domain: 'string',
    },
  );

  // Trust review pins the exact secret name; adding an unapproved secret name fails with TRUST_SECRET
  const authority = { launcher, grantStore: f.grants, executableDirs: [dirname(process.execPath)] };
  const review = await reviewTrust({ tree: f.tree }, authority);
  assert.ok(review.capabilities.some((c) => c.kind === 'secret' && c.id === 'app' && c.scope['name'] === 'VAULT_KEY'));
  await enrollTrust({ tree: f.tree }, authority, review.reviewId);

  const unapprovedOverlay = structuredClone(overlay);
  Object.assign(unapprovedOverlay.services.app.addEnv, {EXTRA_KEY: '${secrets.UNAPPROVED_KEY}'});
  await writeFile(join(f.tree, 'sandbox.yaml'), JSON.stringify(unapprovedOverlay, null, 2));
  await assert.rejects(checkTrust({ tree: f.tree }, authority), { code: 'TRUST_SECRET' });
  await writeFile(join(f.tree, 'sandbox.yaml'), JSON.stringify(overlay, null, 2));

  // Without `spi.secrets: true`, runWorkloads fails closed with SECRET_UNAVAILABLE
  await assert.rejects(
    runWorkloads({ tree: f.tree, machine: f.machine }, authority, { store: f.runs }),
    { code: 'SECRET_UNAVAILABLE' },
  );

  // Register secret-provider@0.1, policy-guard@1, and agent-messaging@1
  const vaultBin = await f.writeExecScript('fake-vault.js', `
    const fs = require('node:fs');
    const req = JSON.parse(fs.readFileSync(0, 'utf8').trim());
    process.stdout.write(JSON.stringify({
      spi: '0.2', id: req.id, ok: true, provider: 'fake-vault',
      result: { backend: 'fixture', resolvedNames: ['VAULT_KEY'], env: { VAULT_KEY: ${JSON.stringify(secretLiteral)} } }
    }) + '\\n');
  `);
  await f.registerProvider('secret-provider@0.1', 'fake-vault', {
    contractVersion: '0.1.0',
    priority: 100,
    features: ['resolve-env'],
    exec: { command: vaultBin },
  });

  const policyFlagFile = join(f.base, 'policy-mode.txt');
  await writeFile(policyFlagFile, 'deny-cmd');
  const guardBin = await f.writeExecScript('fake-guard.js', `
    const fs = require('node:fs');
    const req = JSON.parse(fs.readFileSync(0, 'utf8').trim());
    const mode = fs.readFileSync(${JSON.stringify(policyFlagFile)}, 'utf8').trim();
    if (req.op === 'evaluate-command') {
      const verdict = mode === 'deny-cmd' ? 'deny' : 'allow';
      process.stdout.write(JSON.stringify({
        spi: '0.2', id: req.id, ok: true, provider: 'fake-guard',
        result: { decision: verdict, reason: 'Command policy mode=' + mode }
      }) + '\\n');
    } else if (req.op === 'evaluate-network') {
      const verdict = mode === 'deny-net' ? 'deny' : 'allow';
      process.stdout.write(JSON.stringify({
        spi: '0.2', id: req.id, ok: true, provider: 'fake-guard',
        result: { decision: verdict, reason: 'Network policy mode=' + mode }
      }) + '\\n');
    }
  `);
  await f.registerProvider('policy-guard@1', 'fake-guard', {
    contractVersion: '1.0.0',
    priority: 100,
    features: ['evaluate-command', 'evaluate-network'],
    exec: { command: guardBin },
  });

  const msgBin = await f.writeExecScript('fake-bus.js', `
    const fs = require('node:fs');
    const req = JSON.parse(fs.readFileSync(0, 'utf8').trim());
    fs.appendFileSync(${JSON.stringify(msgLog)}, JSON.stringify(req.params) + '\\n');
    process.stdout.write(JSON.stringify({
      spi: '0.2', id: req.id, ok: true, provider: 'fake-bus', result: { delivered: true }
    }) + '\\n');
  `);
  await f.registerProvider('agent-messaging@1', 'fake-bus', {
    contractVersion: '1.0.0',
    priority: 100,
    features: ['send'],
    exec: { command: msgBin },
  });

  await f.writeSettings([
    'spi:',
    '  secrets: true',
    '  policyGuard: true',
    '  messaging:',
    '    enabled: true',
    '    recipient: room://sandbox-watch',
  ].join('\n') + '\n');

  // Policy guard denying command fails closed with POLICY_DENIED
  await assert.rejects(
    runWorkloads({ tree: f.tree, machine: f.machine }, authority, { store: f.runs }),
    { code: 'POLICY_DENIED', step: 'app' },
  );

  // Allow command, deny network -> run reaches ready, HTTP check reports POLICY_DENIED, context-provider lists active run!
  await writeFile(policyFlagFile, 'deny-net');
  const stop = new AbortController();
  const ready = Promise.withResolvers<Started>();
  const running = runWorkloads(
    { tree: f.tree, machine: f.machine },
    authority,
    { store: f.runs, signal: stop.signal, onReady: (info) => ready.resolve(info) },
  );

  try {
    const started = await ready.promise;
    assert.equal(started.status, 'ready');

    // Run journal MUST NOT contain the resolved secret value
    const journalText = await readFile(join(f.runs, `${started.id}.json`), 'utf8');
    assert.equal(journalText.includes(secretLiteral), false);

    // context-provider@1 reports the live run ID and port
    const pingReply = await handleContextProviderRequest(
      JSON.stringify({ spi: '0.2', id: 'ctx-ping', contract: 'context-provider@1', op: 'spi.ping', params: {} }),
      { store: f.runs },
    );
    assert.equal(pingReply.ok, true);
    assert.deepEqual(pingReply.result, { pong: true });

    const ctxReply = await handleContextProviderRequest(
      JSON.stringify({ spi: '0.2', id: 'ctx-1', contract: 'context-provider@1', op: 'collect', params: { repoRoot: f.tree } }),
      { store: f.runs },
    );
    assert.equal(ctxReply.ok, true);
    assert.ok('items' in ctxReply.result);
    assert.equal(ctxReply.result.items.length, 1);
    assert.ok(ctxReply.result.items[0]);
    assert.equal(ctxReply.result.items[0].id, 'sbx-active-runs');
    assert.match(ctxReply.result.items[0].markdown, new RegExp(started.id));

    const badOp = await handleContextProviderRequest(
      JSON.stringify({ spi: '0.2', id: 'ctx-2', contract: 'context-provider@1', op: 'unknown-op', params: {} }),
      { store: f.runs },
    );
    assert.equal(badOp.ok, false);
    assert.equal(badOp.error.code, 'UNSUPPORTED_OP');

    // Also verify `sbx spi context-provider --run-store` CLI NDJSON mode
    const cliCtx = spawnSync(
      process.execPath,
      [launcher, 'spi', 'context-provider', '--run-store', f.runs],
      {
        input: JSON.stringify({ spi: '0.2', id: 'cli-1', contract: 'context-provider@1', op: 'collect', params: { workspaceRoot: f.tree } }) + '\n',
        encoding: 'utf8',
        env: { PATH: process.env['PATH'], HARNESS_SPI_HOME: f.spiHome },
      },
    );
    assert.equal(cliCtx.status, 0, cliCtx.stderr);
    const parsedCliCtx = json(cliCtx.stdout.trim());
    assert.equal(field(parsedCliCtx,'ok'), true);
    assert.match(textField(parsedCliCtx,'result','items',0,'markdown'), new RegExp(started.id));

    // Check fails with POLICY_DENIED when network guard denies
    const deniedChecks = await checkRun({ store: f.runs, tree: f.tree, id: started.id });
    assert.equal(deniedChecks.checks[0]?.status, 'failed');
    assert.equal(deniedChecks.checks[0]?.code, 'POLICY_DENIED');

    // Flip network guard to allow -> check passes, proving the workload received VAULT_KEY in memory!
    await writeFile(policyFlagFile, 'allow');
    const passedChecks = await checkRun({ store: f.runs, tree: f.tree, id: started.id });
    assert.equal(passedChecks.checks[0]?.status, 'passed');
  } finally {
    stop.abort();
    await running.catch(() => {});
    await downRun({ store: f.runs, tree: f.tree }).catch(() => {});
  }

  // Verify agent-messaging@1 received notifications without any secret values
  const event = { type: 'status', run: 'test-run', generation: 2, to: 'ready', reason: secretLiteral } as const;
  await publishRunNotification({
    event,
    root: f.tree,
    machine: f.machine,
  });
  const sentMessages = await readFile(msgLog, 'utf8');
  assert.match(sentMessages, /room:\/\/sandbox-watch/);
  assert.equal(sentMessages.includes(secretLiteral), false);
  assert.deepEqual(sentMessages.trim().split('\n').map(line => json(line)).find(item => field(item, 'correlationId') === 'test-run:2'), {
    to: 'room://sandbox-watch', body: 'Sandbox run test-run moved to ready.', correlationId: 'test-run:2',
  });
  await f.registerProvider('agent-messaging@1', 'fake-bus', {
    contractVersion: '1.0.0', features: ['send'], static: { delivered: false },
  });
  assert.deepEqual(await publishRunNotification({
    event: { type: 'status', run: 'test-run', to: 'ready' }, root: f.tree, machine: f.machine,
  }), { sent: false, provider: 'fake-bus' });

  // Verify voice-profile@0.1 directives and spiStatusReport
  await f.registerProvider('voice-profile@0.1', 'plain-english', {
    contractVersion: '0.1.0',
    priority: 100,
    features: ['render-directives'],
    static: { profileId: 'plain', standard: 'plain', doRules: [], dontRules: [], checklist: [], systemPrompt: 'Write clear, active-voice sentences.' },
  });
  await f.writeSettings('spi:\n  voiceProfile: plain-english\n');
  const voice = await resolveVoiceDirectives({ root: f.tree, machine: f.machine });
  assert.deepEqual(voice, { provider: 'plain-english', directives: 'Write clear, active-voice sentences.' });

  const status = await spiStatusReport({ tree: f.tree, machine: f.machine });
  assert.equal(status.version, 1);
  assert.equal(status.spiHome, f.spiHome);
  assert.equal(status.contracts.length, 9);
  assert.ok(status.contracts.some((c) => c.contract === 'context-provider@1' && c.role === 'provider'));
});

void test('enabled policy requires applicable coverage and canonical decisions', async (t) => {
  const f = await makeSpiFixture(t);
  const options = { root: f.tree, machine: f.machine, step: 'fixture', executable: '/bin/echo', url: 'http://127.0.0.1:8181' };
  await f.writeSettings('spi:\n  policyGuard: true\n');
  await assert.rejects(enforceNetworkPolicy(options), { code: 'POLICY_UNAVAILABLE' });
  await f.registerProvider('policy-guard@1', 'command', {
    features: ['evaluate-command'], static: { verdict: 'allow' },
  });
  await assert.rejects(enforceCommandPolicy(options), { code: 'POLICY_UNAVAILABLE' });
  await assert.rejects(enforceNetworkPolicy(options), { code: 'POLICY_UNAVAILABLE' });
  await f.registerProvider('policy-guard@1', 'network', {
    features: ['evaluate-network'], static: { decision: 'ask' },
  });
  await assert.rejects(enforceNetworkPolicy(options), { code: 'POLICY_DENIED' });
});

void test('incomplete scan, redaction and secret results stop enabled operations', async (t) => {
  const f = await makeSpiFixture(t);
  const options = { root: f.tree, machine: f.machine };
  await f.writeSettings('spi:\n  dlp: true\n  secrets: true\n');
  const clean = { clean: true, findings: [], findingCount: 0 };
  for (const [scan, redact] of [[clean, { ...clean, changed: false }],
    [{ ...clean, decision: 'allow' }, { ...clean, changed: true }]]) {
    await f.registerProvider('dlp-sanitizer@0.1', 'pipeline', {
      features: ['scan-payload', 'redact-payload'], static: { 'scan-payload': scan, 'redact-payload': redact },
    });
    await assert.rejects(sanitizeForAi('private', options), { code: 'DLP_UNAVAILABLE' });
  }
  await f.registerProvider('secret-provider@0.1', 'fixture', {
    features: ['resolve-env'], static: { env: { KEY: 'synthetic' } },
  });
  await assert.rejects(resolveRunSecrets(['KEY'], options), { code: 'SECRET_UNAVAILABLE' });
  await f.registerProvider('secret-provider@0.1', 'fixture', {
    features: ['resolve-env'], static: { backend: 'fixture', env: { KEY: 'synthetic' }, resolvedNames: [] },
  });
  await assert.rejects(resolveRunSecrets(['KEY'], options), { code: 'SECRET_MISSING' });
});
