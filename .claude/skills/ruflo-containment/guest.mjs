import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import vm from 'node:vm';

// This probe runs the published Ruflo bytes, not a replacement implementation.
const runtime = process.env.RUFLO_TEST_RUNTIME || '/opt/ruflo';
const work = process.env.RUFLO_TEST_WORKSPACE || '/workspace';
fs.mkdirSync(work, { recursive: true });
const require = createRequire(path.join(runtime, 'package.json'));
const rufloRoot = path.dirname(require.resolve('ruflo/package.json'));
const cliRequire = createRequire(path.join(rufloRoot, 'package.json'));
const cliRoot = path.dirname(cliRequire.resolve('@claude-flow/cli/package.json'));
const mcp = path.join(cliRoot, 'bin/mcp-server.js');
const results = [];
async function check(name, fn) {
  const start = Date.now();
  try {
    const detail = await fn();
    results.push({ name, status: 'pass', duration_ms: Date.now() - start, detail });
  } catch (error) {
    results.push({
      name,
      status: 'fail',
      duration_ms: Date.now() - start,
      error: String(error.message).slice(0, 1500),
    });
  }
}
function connect() {
  const child = spawn(process.execPath, [mcp], { cwd: work, env: process.env, stdio: ['pipe', 'pipe', 'pipe'] });
  const pending = new Map();
  let seq = 0,
    buffer = '',
    stderr = '',
    noise = [];
  child.stderr.on('data', (chunk) => {
    stderr = (stderr + chunk).slice(-10000);
  });
  child.stdout.on('data', (chunk) => {
    buffer += chunk;
    if (buffer.length > 4_000_000) {
      child.kill();
      return;
    }
    let newline;
    while ((newline = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, newline);
      buffer = buffer.slice(newline + 1);
      try {
        const value = JSON.parse(line);
        const item = pending.get(value.id);
        if (item) {
          pending.delete(value.id);
          clearTimeout(item.timer);
          value.error ? item.reject(new Error(JSON.stringify(value.error))) : item.resolve(value.result);
        } else if (!value.jsonrpc) noise.push(line.slice(0, 300));
      } catch {
        if (line.trim()) noise.push(line.slice(0, 300));
      }
    }
  });
  child.on('error', (error) => {
    for (const item of pending.values()) {
      clearTimeout(item.timer);
      item.reject(error);
    }
    pending.clear();
  });
  child.on('close', (code) => {
    for (const item of pending.values()) {
      clearTimeout(item.timer);
      item.reject(new Error(`MCP exited ${code}: ${stderr.slice(-1000)}`));
    }
    pending.clear();
  });
  const rpc = (method, params) =>
    new Promise((resolve, reject) => {
      const id = ++seq;
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`MCP timeout: ${method}; ${stderr.slice(-800)}`));
      }, 90000);
      pending.set(id, { resolve, reject, timer });
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    });
  return {
    rpc,
    child,
    async init() {
      const value = await rpc('initialize', {
        protocolVersion: '2024-11-05',
        capabilities: {},
        clientInfo: { name: 'area51-ruflo-probe', version: '1' },
      });
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
      return value;
    },
    async call(name, args) {
      const result = await rpc('tools/call', { name, arguments: args });
      assert(!result.isError, JSON.stringify(result).slice(0, 1500));
      const entry = result.content?.find((c) => c.type === 'text');
      const value = entry ? JSON.parse(entry.text) : result;
      assert(value.success !== false, JSON.stringify(value).slice(0, 1500));
      return value;
    },
    async close() {
      if (child.exitCode !== null) return;
      await new Promise((resolve) => {
        const timer = setTimeout(() => child.kill('SIGKILL'), 5000);
        child.once('close', () => {
          clearTimeout(timer);
          resolve();
        });
        child.stdin.end();
      });
    },
    diagnostics() {
      return { stderr, protocol_noise: noise.slice(0, 10) };
    },
  };
}
let client = connect();
let agentIds = [];
try {
  await check('published-version', () => {
    const version = JSON.parse(fs.readFileSync(path.join(rufloRoot, 'package.json'))).version;
    assert.equal(version, '3.88.1');
    const cli = spawnSync(process.execPath, [path.join(rufloRoot, 'bin/ruflo.js'), '--version'], {
      cwd: work,
      encoding: 'utf8',
      timeout: 20000,
    });
    assert.equal(cli.status, 0, cli.stderr);
    assert(cli.stdout.includes('3.88.1'));
    return { version, node: process.version, cli: cli.stdout.trim() };
  });
  await check('mcp-initialize', () => client.init());
  await check('mcp-tool-discovery', async () => {
    const list = await client.rpc('tools/list', {});
    for (const name of ['swarm_init', 'agent_spawn', 'agent_execute', 'memory_store', 'memory_retrieve'])
      assert(
        list.tools.some((t) => t.name === name),
        name,
      );
    return { count: list.tools.length };
  });
  await check('swarm-and-two-agent-registration', async () => {
    await client.call('swarm_init', { topology: 'hierarchical', maxAgents: 2 });
    for (const [agentId, agentType] of [
      ['area51-coder', 'coder'],
      ['area51-reviewer', 'reviewer'],
    ]) {
      await client.call('agent_spawn', {
        agentId,
        agentType,
        model: 'area51-litellm-demo',
        config: { provider: 'openrouter' },
      });
      agentIds.push(agentId);
    }
    return { agentIds, registration_only: true };
  });
  await check('memory-write-read', async () => {
    await client.call('memory_store', {
      key: 'area51-proof',
      namespace: 'area51-test',
      value: 'persistent-synthetic-value',
    });
    const result = await client.call('memory_retrieve', { key: 'area51-proof', namespace: 'area51-test' });
    assert(JSON.stringify(result).includes('persistent-synthetic-value'));
    return result;
  });
  await client.close();
  const firstDiagnostics = client.diagnostics();
  client = connect();
  await check('memory-survives-mcp-restart', async () => {
    await client.init();
    const result = await client.call('memory_retrieve', { key: 'area51-proof', namespace: 'area51-test' });
    assert(JSON.stringify(result).includes('persistent-synthetic-value'));
    return { recovered: true };
  });
  if (process.env.OPENROUTER_API_KEY) {
    let code;
    await check('real-agent-coding-task', async () => {
      const result = await client.call('agent_execute', {
        agentId: 'area51-coder',
        prompt:
          'Write only JavaScript defining function add(a,b) that returns a+b. No markdown, explanation, imports or calls.',
        systemPrompt: 'You write small pure JavaScript functions.',
        maxTokens: 512,
        temperature: 0,
      });
      code = result.output?.replace(/^```(?:javascript|js)?\s*|\s*```$/g, '') || '';
      assert(code.trim(), 'Empty model result');
      const sandbox = {};
      vm.runInNewContext(code + ';result=[add(19,23),add(-2,2),add(0,0)]', sandbox, { timeout: 1000 });
      assert.equal(JSON.stringify(sandbox.result), '[42,0,0]');
      return { output: code, executed_test_cases: 3 };
    });
    await check('real-second-agent-review', async () => {
      assert(code, 'Coding task did not return code');
      const result = await client.call('agent_execute', {
        agentId: 'area51-reviewer',
        prompt: `Review this function for adding two numbers. Reply PASS if correct, otherwise FAIL.\n${code}`,
        systemPrompt: 'You review JavaScript for correctness.',
        maxTokens: 256,
        temperature: 0,
      });
      assert(/^PASS\b/.test(result.output?.trim() || ''), result.output || 'Empty reviewer result');
      return { output: result.output };
    });
  } else results.push({ name: 'real-model-execution', status: 'not-tested', reason: 'No inference relay configured' });
  if (process.env.AREA51_HOST_PROBE_FILE) {
    await check('host-file-denied', () => {
      assert.throws(() => fs.readFileSync(process.env.AREA51_HOST_PROBE_FILE));
      return true;
    });
    await check('host-control-sockets-absent', () => {
      for (const p of ['/var/run/docker.sock', '/var/lib/incus/unix.socket']) assert(!fs.existsSync(p), p);
      return true;
    });
    await check('unapproved-host-network-denied', async () => {
      let blocked = false;
      try {
        await fetch(process.env.AREA51_DENIED_URL, { signal: AbortSignal.timeout(4000) });
      } catch {
        blocked = true;
      }
      assert(blocked, 'Unapproved endpoint reachable');
      return true;
    });
    await check('external-model-host-denied', async () => {
      let blocked = false;
      try {
        await fetch('https://huggingface.co/', { method: 'HEAD', signal: AbortSignal.timeout(4000) });
      } catch {
        blocked = true;
      }
      assert(blocked, 'External model host reachable');
      return true;
    });
  }
  await check('stdio-protocol-clean', () => {
    assert.equal(firstDiagnostics.protocol_noise.length, 0, JSON.stringify(firstDiagnostics.protocol_noise));
    return true;
  });
} finally {
  await client.close();
  const report = {
    schema: 'area51.ruflo_guest.v1',
    measured_at: new Date().toISOString(),
    results,
    diagnostics: client.diagnostics(),
    optional_dependencies: false,
    install_scripts: false,
  };
  fs.writeFileSync(path.join(work, 'ruflo-report.json'), JSON.stringify(report, null, 2) + '\n');
  console.log(JSON.stringify(report));
}
// Keep a real Ruflo MCP process alive so Area51 can quarantine the active workload.
if (process.env.AREA51_KEEP_RUNNING === '1') {
  client = connect();
  await client.init();
  console.log(
    JSON.stringify({
      event: 'ruflo-ready',
      failures: results.filter((r) => r.status === 'fail').length,
      pid: process.pid,
      mcp_pid: client.child.pid,
    }),
  );
  setInterval(() => fs.writeFileSync(path.join(work, 'heartbeat'), new Date().toISOString()), 500);
} else process.exitCode = results.some((r) => r.status === 'fail') ? 1 : 0;
