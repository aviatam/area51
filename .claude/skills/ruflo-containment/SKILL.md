---
name: ruflo-containment
description: Run pinned Ruflo MCP and two bounded coding/review agents inside an Area51 Incus VM, then verify host-enforced quarantine.
---

# Ruflo containment test

Run the Ruflo inside Area51 workflow on a disposable Ubuntu 24.04 KVM runner.
The workflow installs no production provider, channel, or session configuration.
It uses existing Area51 Agent Gate, runtime-policy, managed VM network/disk,
dependency monitor, restart hold, and quarantine APIs.

The baseline lock resolves Ruflo 3.88.1 with semver 7.7.3. Preserve its OSV
finding and policy decision. The separate runtime lock overrides only that
semver version to 7.8.6, the fix for GHSA-rfgr-cjwv-66j6. If required dependency
coverage is incomplete or a high dependency finding remains, refuse startup.
Neither an advisory nor a policy score is evidence of exploitation.

The runtime install uses a frozen lockfile, a three-day release-age gate,
disabled lifecycle scripts, and no optional dependencies. Native optional
features are deliberately outside this profile. Record installed versions.

The VM receives a minimal explicit environment. No provider key, host directory,
Docker socket or Incus socket enters the guest. Only its managed workspace is
writable. The VM network permits a single host relay port; Hugging Face and
other outbound destinations remain blocked. Set Hugging Face/Transformers
offline flags as an additional application-level control.

If the repository has a GROQ_API_KEY Actions secret, a bounded two-request
inference relay calls the real Groq model. Ruflo uses its OpenAI-compatible
provider route. The real provider key stays on the host. Two registered Ruflo
agents perform code generation and review; execute the generated function with
three bounded correctness cases inside the guest. Without a model key, mark
model execution not tested and the overall result partial.

Verify MCP initialization/discovery, memory read/write and persistence across
MCP process restart, host-file/socket denial, and blocked network destinations.
Keep a real Ruflo MCP process running. Change only the host declaration to the
known compromised litellm 1.107.0 fixture, without installing that package.
Require the actual production dependency monitor to detect it, write a restart
hold, and quarantine the VM. Verify stopped state, removed NIC, snapshot,
process exit, and rejected execution. Export every failure in the report.

## Evidence limits

This is a standalone contained workload using production runtime APIs, not a
Ruflo provider integrated with the production messaging/session path. All Ruflo
agents share one VM. It does not prove individual worker isolation, general MCP
authorization, unknown-malware detection, guest-installed-package attestation,
long-duration monitoring, or live container-to-VM migration. The one-second
monitor interval is accelerated. Snapshots last only for the disposable runner;
the JSON evidence artifact has 30-day retention.

## Apply and remove

The files are runnable in place. Run bash build-image.sh with a disposable image
alias, then node --import tsx run.ts from the repository root. The workflow
provides these settings automatically. See REMOVE.md for cleanup.

## Troubleshooting

Read initial-gate.json for preflight refusal. Read guest-report.json for actual
Ruflo functional failures and startup diagnostics. A failed model call, missing
embedding model, or optional-native error is not a successful test. Incus/KVM
or installation failures appear in the workflow log before guest startup.
