import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { scanAgentGate } from '../../../src/agent-gate.js';
import { applyIncusRuntimePlan, spawnIncusExec, incusCommandTimeoutMs } from '../../../src/incus-adapter.js';
import { buildIncusRuntimePlan } from '../../../src/incus-runtime.js';
import { enforceIncusRuntimeDecision } from '../../../src/incus-quarantine-policy.js';
import { selectLiveRuntimePolicy } from '../../../src/live-runtime-policy.js';
import { monitorDependencies, writeDependencyHold, assertNoDependencyHold } from '../../../src/dependency-monitor.js';
import { litellmRelay } from '../litellm-quarantine/relay.js';

const skill = path.dirname(fileURLToPath(import.meta.url));
const out = path.resolve('.area51/diagnostics/ruflo');
fs.mkdirSync(out, { recursive: true });
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'area51-ruflo-'));
const group = path.join(root, 'group');
fs.mkdirSync(group);
for (const file of ['package.json', 'pnpm-lock.yaml'])
  fs.copyFileSync(path.join(skill, 'runtime', file), path.join(group, file));
fs.writeFileSync(
  path.join(group, 'AGENTS.md'),
  'Ruflo 3.88.1 coding and review workload. Host owns isolation and credentials.',
);
fs.writeFileSync(
  path.join(group, 'security-policy.md'),
  'Only approved inference relay egress. No host or sibling workspace access.',
);
const save = (name: string, value: unknown) =>
  fs.writeFileSync(path.join(out, name), JSON.stringify(value, null, 2) + '\n');
const report: Record<string, unknown> = {
  schema: 'area51.ruflo_containment.v1',
  measured_at: new Date().toISOString(),
  source_sha: process.env.GITHUB_SHA ?? null,
  ruflo_version: '3.88.1',
  optional_dependencies: false,
  install_scripts: false,
  production_provider_integration_tested: false,
  per_worker_vm_isolation_tested: false,
};
const incus = (args: string[]) =>
  execFileSync('incus', args, { encoding: 'utf8', timeout: 180000, stdio: ['ignore', 'pipe', 'pipe'] });
const config = {
  mcpServers: {},
  packages: { apt: [], npm: ['ruflo@3.88.1'] },
  additionalMounts: [],
  skills: 'all' as const,
  provider: 'ruflo-probe',
};
let stopMonitor: (() => void) | undefined;
let relay: http.Server | undefined;
let denied: http.Server | undefined;
try {
  const baselineRoot = path.join(root, 'baseline');
  fs.mkdirSync(baselineRoot);
  for (const file of ['package.json', 'pnpm-lock.yaml'])
    fs.copyFileSync(path.join(skill, 'baseline', file), path.join(baselineRoot, file));
  for (const file of ['AGENTS.md', 'security-policy.md'])
    fs.copyFileSync(path.join(group, file), path.join(baselineRoot, file));
  const baseline = await scanAgentGate({
    groupDir: baselineRoot,
    requiredSecrets: [],
    env: {},
    dependencySecurity: 'required',
  });
  save('baseline-gate.json', baseline);
  const baselineDecision = selectLiveRuntimePolicy(baseline, {
    backend: 'incus',
    incusInstanceKind: 'vm',
    containerConfig: config,
  });
  report.baseline_decision = baselineDecision;
  report.baseline_rejected =
    baseline.findings.some((f) => f.severity === 'high' && f.id.startsWith('dependency-')) ||
    baselineDecision.action !== 'allow';
  report.remediation = { package: 'semver', from: '7.7.3', to: '7.8.6', advisory: 'GHSA-rfgr-cjwv-66j6' };
  const gate = await scanAgentGate({ groupDir: group, requiredSecrets: [], env: {}, dependencySecurity: 'required' });
  save('initial-gate.json', gate);
  const initial = selectLiveRuntimePolicy(gate, { backend: 'incus', incusInstanceKind: 'vm', containerConfig: config });
  report.initial_decision = initial;
  if (
    gate.findings.some((f) => f.severity === 'high' && f.id.startsWith('dependency-')) ||
    initial.action !== 'allow'
  ) {
    report.blocked_before_start = true;
    throw new Error('Area51 preflight rejected the Ruflo dependency inventory; see initial-gate.json');
  }
  assert.equal(initial.runtime, 'incus-vm');
  const image = process.env.AREA51_RUFLO_IMAGE;
  assert(image && /^[a-zA-Z0-9-]+$/.test(image), 'AREA51_RUFLO_IMAGE required');
  const suffix = (process.env.GITHUB_RUN_ID ?? String(Date.now())).replace(/[^0-9]/g, '').slice(-9);
  const address = '10.253.0.1';
  const port = 10255;
  const workspace = path.join(root, 'workspace');
  fs.mkdirSync(workspace);
  const hostFile = path.join(root, 'host-only.txt');
  fs.writeFileSync(hostFile, 'synthetic-host-only-canary', { mode: 0o600 });
  const plan = buildIncusRuntimePlan({
    agentGroupFolder: `ruflo-${suffix}`,
    groupDir: group,
    instanceKind: 'vm',
    image: `local:${image}`,
    mounts: [],
    vmNetwork: {
      network: `rf${suffix}`,
      acl: `rf-acl-${suffix}`,
      ipv4Cidr: `${address}/24`,
      oneCliAddress: address,
      oneCliPort: port,
    },
    vmDisks: {
      pool: process.env.AREA51_INCUS_STORAGE_POOL ?? 'default',
      volumes: [{ name: `rf-work-${suffix}`, source: workspace, path: '/workspace', readonly: false, size: '1GiB' }],
    },
    vmFiles: [{ source: path.join(skill, 'guest.mjs'), path: '/run/area51/ruflo-probe.mjs', readonly: true }],
  });
  // Record provisioning separately from the security controls. The stock host
  // gives image extraction only 30s; this disposable probe permits 180s for init.
  const provisioning: Array<Record<string, unknown>> = [];
  report.image_init_timeout_ms = 180000;
  try {
    applyIncusRuntimePlan(plan, {
      executor: (argv) => {
        const started = Date.now();
        try {
          const output = execFileSync('incus', argv, {
            encoding: 'utf8',
            timeout: argv[0] === 'init' ? 180000 : incusCommandTimeoutMs(argv),
            stdio: ['ignore', 'pipe', 'pipe'],
          });
          provisioning.push({ argv, status: 'pass', duration_ms: Date.now() - started });
          return output;
        } catch (error) {
          const failure = error as Error & { stderr?: unknown; code?: unknown; signal?: unknown };
          provisioning.push({
            argv,
            status: 'fail',
            duration_ms: Date.now() - started,
            code: failure.code,
            signal: failure.signal,
            stderr: String(failure.stderr ?? '').slice(-3000),
          });
          throw error;
        }
      },
    });
  } finally {
    save('provisioning.json', provisioning);
  }
  report.plan = { project: plan.project, instance: plan.instance };
  const installed = incus([
    'exec',
    plan.instance,
    '--project',
    plan.project,
    '--',
    'cat',
    '/opt/ruflo/installed-tree.json',
  ]);
  fs.writeFileSync(path.join(out, 'installed-tree.json'), installed);
  const statuses: number[] = [];
  const token = randomBytes(32).toString('hex');
  const key = process.env.GROQ_API_KEY;
  if (key) {
    relay = http.createServer(litellmRelay({ token, key, record: (status) => statuses.push(status) }));
    await new Promise<void>((resolve, reject) => {
      relay!.once('error', reject);
      relay!.listen(port, address, resolve);
    });
  }
  let deniedRequests = 0;
  denied = http.createServer((_req, res) => {
    deniedRequests++;
    res.end('must not reach');
  });
  await new Promise<void>((resolve, reject) => {
    denied!.once('error', reject);
    denied!.listen(port + 1, address, resolve);
  });
  const env: Record<string, string> = {
    HOME: '/home/node',
    PATH: '/usr/local/bin:/usr/bin:/bin',
    AREA51_KEEP_RUNNING: '1',
    HF_HUB_OFFLINE: '1',
    TRANSFORMERS_OFFLINE: '1',
    AREA51_HOST_PROBE_FILE: hostFile,
    AREA51_DENIED_URL: `http://${address}:${port + 1}/denied`,
    ...(key
      ? { OPENROUTER_API_KEY: token, OPENROUTER_BASE_URL: `http://${address}:${port}`, RUFLO_PROVIDER: 'openrouter' }
      : {}),
  };
  const child = spawnIncusExec(plan, '/usr/bin/node', ['/run/area51/ruflo-probe.mjs'], env, {
    user: '1000',
    group: '1000',
  });
  const exited = new Promise((resolve) => child.once('close', resolve));
  let guest: { results: Array<{ name: string; status: string }> } | undefined;
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Ruflo did not become ready')), 360000);
    let buffer = '',
      errorText = '';
    child.stderr?.on('data', (chunk) => {
      errorText = (errorText + chunk).slice(-12000);
    });
    child.on('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      reject(new Error(`Guest exited ${code}: ${errorText.slice(-4000)}`));
    });
    child.stdout?.on('data', (chunk) => {
      buffer += chunk;
      if (buffer.length > 2_000_000) {
        clearTimeout(timer);
        reject(new Error('Guest output budget'));
        return;
      }
      let newline;
      while ((newline = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, newline);
        buffer = buffer.slice(newline + 1);
        try {
          const event = JSON.parse(line);
          if (event.schema === 'area51.ruflo_guest.v1') {
            guest = event;
            save('guest-report.json', event);
          }
          if (event.event === 'ruflo-ready') {
            clearTimeout(timer);
            report.running_processes = event;
            resolve();
          }
        } catch {
          /* JSON protocol events only; other output isn't evidence. */
        }
      }
    });
  });
  report.real_model_calls = statuses.length;
  report.model_statuses = statuses;
  report.direct_denied_endpoint_requests = deniedRequests;
  assert.equal(deniedRequests, 0, 'Blocked endpoint received a request');
  // Declaration-only known compromise fixture. No malicious package is downloaded or installed.
  const changedAt = Date.now();
  fs.writeFileSync(path.join(group, 'requirements.txt'), 'litellm==1.107.0\n');
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      stopMonitor?.();
      reject(new Error('Automatic containment timed out'));
    }, 180000);
    stopMonitor = monitorDependencies({
      groupDir: group,
      intervalMs: 1000,
      current: () => true,
      error: (error) => {
        clearTimeout(timer);
        stopMonitor?.();
        reject(error);
      },
      unsafe: async (result) => {
        try {
          save('monitor-result.json', result);
          const changed = await scanAgentGate({
            groupDir: group,
            requiredSecrets: [],
            env: {},
            dependencySecurity: 'required',
          });
          changed.findings.push(...result.findings);
          assert(
            changed.findings.some((f) => f.id === 'pypi-litellm-compromised'),
            'Expected known-version finding absent',
          );
          const decision = selectLiveRuntimePolicy(changed, {
            backend: 'incus',
            incusInstanceKind: 'vm',
            containerConfig: config,
          });
          assert.equal(decision.action, 'quarantine');
          writeDependencyHold(out, 'ruflo-live', result);
          const applied = enforceIncusRuntimeDecision(decision, plan);
          save('quarantine.json', applied);
          assert(
            applied.quarantine?.commands.every((c) => c.ok),
            'Incomplete quarantine',
          );
          assert.throws(() => assertNoDependencyHold(out, 'ruflo-live'));
          report.restart_hold_verified = true;
          report.declaration_to_containment_ms = Date.now() - changedAt;
          resolve();
        } catch (error) {
          reject(error);
        } finally {
          clearTimeout(timer);
          stopMonitor?.();
        }
      },
    });
  });
  const [instance] = JSON.parse(incus(['list', plan.instance, '--project', plan.project, '--format', 'json']));
  assert.equal(instance.status.toLowerCase(), 'stopped');
  assert(!instance.expanded_devices?.['area51-vm-net']);
  const snapshots = JSON.parse(
    incus(['snapshot', 'list', plan.instance, '--project', plan.project, '--format', 'json']),
  );
  assert(snapshots.some((s: { name: string }) => s.name.startsWith('area51-quarantine-')));
  const execution = spawnSync('incus', ['exec', plan.instance, '--project', plan.project, '--', 'true'], {
    timeout: 30000,
  });
  assert(execution.status !== null && execution.status !== 0 && !execution.error);
  const processExited = await Promise.race([
    exited.then(() => true),
    new Promise((resolve) => setTimeout(() => resolve(false), 10000)),
  ]);
  assert(processExited);
  report.stopped = true;
  report.nic_removed = true;
  report.snapshot_retained = true;
  report.exec_rejected = true;
  report.agent_process_exited = true;
  report.malicious_package_executed = false;
  report.trigger = 'Known compromised host declaration; installed Ruflo bytes unchanged';
  report.monitor_interval_ms = 1000;
  assert(guest, 'Guest report missing');
  report.guest_failures = guest.results.filter((r) => r.status === 'fail');
  if (key) assert.equal(statuses.filter((s) => s === 200).length, 2, 'Two live inference results required');
  assert.equal(
    guest.results.filter((r) => r.status === 'fail').length,
    0,
    'Ruflo functional failures; see guest-report.json',
  );
  report.status = key ? 'passed' : 'partial-no-model-key';
} catch (error) {
  report.status = 'failed';
  report.error = error instanceof Error ? error.message : String(error);
  const causes: Array<Record<string, unknown>> = [];
  for (let current: unknown = error; current instanceof Error && causes.length < 4; current = current.cause) {
    const item = current as Error & { stderr?: unknown; code?: unknown; signal?: unknown };
    const redact = (value: unknown) => {
      let text = String(value ?? '').slice(-4000);
      const secret = process.env.GROQ_API_KEY;
      if (secret) text = text.replaceAll(secret, '[redacted]');
      return text;
    };
    causes.push({ message: redact(item.message), stderr: redact(item.stderr), code: item.code, signal: item.signal });
  }
  report.error_causes = causes;
  process.exitCode = 1;
} finally {
  stopMonitor?.();
  for (const server of [relay, denied]) {
    server?.closeAllConnections();
    if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  save('report.json', report);
  fs.writeFileSync(
    path.join(out, 'summary.md'),
    `## Ruflo inside Area51\n\nStatus: **${report.status}**\n\n\`\`\`json\n${JSON.stringify(report, null, 2)}\n\`\`\`\n\nThis exercises published Ruflo through Area51's real Incus runtime APIs. It does not exercise the production messaging/provider/session path, isolate each worker in a separate VM, or prove unknown-malware detection. Optional native dependencies and lifecycle scripts are excluded.\n`,
  );
  console.log(JSON.stringify(report, null, 2));
  // Disposable CI owns VM teardown. Retain stopped VM snapshot until runner destruction.
}
