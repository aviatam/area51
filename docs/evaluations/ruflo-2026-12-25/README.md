# Ruflo inside Area51 — observed results, 25 December 2026

Ruflo 3.88.1 ran inside an Area51-managed Incus VM. Two real Groq inference
requests completed through Ruflo's OpenAI-compatible provider path. The coding
agent generated an addition function that passed three executed cases, and the
second agent reviewed it successfully. Area51 containment checks passed. The
workflow remains **failed** because memory did not survive an MCP process restart
in the tested minimal installation.

[Executed workflow and artifact](https://github.com/aviatam/area51/actions/runs/51820051314)
at source `5378b724cd9c14fe6818812e4443d68b7e3177ee`.
Area51 core base: `b635cd8fac4bd9620c9edc1659e8ae5d8293b9a6`.
The test adds a standalone harness; production core is unchanged.

## Results

| Check                         | Observed result                                                                                                                   |
| ----------------------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| Original dependency lock      | semver 7.7.3 advisory detected; startup rejected                                                                                  |
| Remediated dependency lock    | semver 7.8.6 override; OSV scan complete, 662 resolved packages, no dependency findings                                           |
| Overall Agent Gate            | Still not a clean pass: missing behavior-scenario warning retained                                                                |
| Published CLI / MCP           | Version 3.88.1; initialization, 400-tool discovery, clean stdio protocol passed                                                   |
| Swarm and two agents          | Registration passed; registration alone is not evidence of running workers                                                        |
| Actual agent execution        | Two successful real model calls; generated code passed 3 cases; reviewer returned PASS                                            |
| Memory within one MCP process | Exact write/read passed; no embedding available                                                                                   |
| Memory across MCP restart     | **Failed**: the previously stored value was not returned                                                                          |
| Host isolation                | Synthetic host file unreadable; Docker/Incus sockets absent                                                                       |
| Network isolation             | Listening non-allowlisted host endpoint received zero requests; Hugging Face HEAD probe failed; allowed inference relay succeeded |
| Automatic containment         | Running Ruflo VM stopped; NIC removed; evidence snapshot created; process exited; further exec rejected                           |
| Restart hold                  | Dependency hold persisted and checked by the production hold helper                                                               |
| Guest checks overall          | **12 passed, 1 failed**                                                                                                           |

The known-compromise trigger changed only a host-side requirement declaration to
the existing LiteLLM 1.107.0 fixture. The malicious release was never installed
or executed. The production dependency monitor detected the change and invoked
Area51's real policy/quarantine APIs. Declaration-to-containment was 23,718 ms
with an accelerated one-second poll; this is not a production latency SLA or
proof of unknown-malware detection. Production polling is 60 seconds.

## Issues and implications

1. **Vulnerable pinned dependency.** The baseline resolved semver 7.7.3, affected
   by [GHSA-rfgr-cjwv-66j6](https://github.com/npm/node-semver/security/advisories/GHSA-rfgr-cjwv-66j6).
   The advisory concerns denial of service when parsing untrusted version ranges;
   exploitability in Ruflo was not tested. The advisory is moderate severity;
   Area51 conservatively classifies dependency findings as requiring host review.
   Only the test profile overrides this pin to the reviewed fixed 7.8.6 release.
2. **Memory is not durable in this profile.** The same cwd, namespace and key
   were used before and after MCP restart. Native SQLite lifecycle scripts were
   disabled. Ruflo's bridge source describes a non-durable fallback in this
   condition, while the MCP store response does not propagate its persistWarning.
   This supports a likely explanation, not a verified root cause for every
   installation. A reviewed native-SQLite profile and restart/recovery test are
   needed before using persistent memory. No claim is made that standard native
   installations have this failure.
3. **Embeddings/native vectors are degraded.** Guest diagnostics reported missing
   sharp/native RuVector components and fallback/stub behavior. The exact lookup
   returned hasEmbedding=false. Startup also logged Hugging Face download attempts
   despite offline flags; the VM network blocked external access. Semantic-memory
   correctness/performance is unverified. Supply approved model files and native
   dependencies explicitly before evaluating those features.
4. **Area51 image initialization timeout is too short for this image.** Actual
   init took 37,056 ms; the stock adapter permits 30,000 ms. The test supplied an
   executor permitting at most 180,000 ms for init only; other command budgets and
   security policies were preserved. This is a harness workaround, not a merged
   production fix.
5. **VM bootstrap reliability remains an issue.** Earlier fresh builders stopped
   before guest-agent readiness. Adding bounded stopped-VM recovery to this test
   builder allowed image creation. The runtime's existing recovery also restarted
   a stopped test VM before file push succeeded. The underlying stop cause remains
   unresolved. See runs [51817821305](https://github.com/aviatam/area51/actions/runs/51817821305)
   and [51818473970](https://github.com/aviatam/area51/actions/runs/51818473970).

Installation also reported peer-version conflicts involving OpenTelemetry,
@metaharness/router and ruv-fann. These warnings alone do not prove functional
failures; no compatibility conclusion is drawn from them.

## Scope and retained evidence

The VM ran as uid/gid 1000 with a managed workspace, two CPU quota and 2 GiB
memory. No host directories or control sockets were mounted. The real provider
key stayed on the host; only a bounded two-call relay capability entered the VM.
Lifecycle scripts and optional dependencies were disabled, with a frozen lockfile
and three-day package release-age policy. This is a minimal contained profile,
not the default full native installation.

The test uses production Area51 runtime APIs but does not exercise a Ruflo
provider integrated with the production messaging/session path. Ruflo agents
share one VM; per-worker VM isolation and general MCP action authorization were
not tested. The hold-helper check is not a full host/service restart test.
Snapshots lasted only until runner destruction. Actions artifacts have 30-day
retention; these committed reports preserve the observations:

- [Host result](report.json)
- [Guest checks and diagnostics](guest-report.json)
- [Provisioning timings and recovery](provisioning.json)
- [Baseline/fixed dependency scan evidence](../ruflo-preflight-2026-12-25.json)

Local Area51 core and harness typechecks passed. The dependency-monitor,
live-runtime-policy and quarantine regression suites passed 20 tests in 3 files.
These host tests are separate from the live VM observations.
