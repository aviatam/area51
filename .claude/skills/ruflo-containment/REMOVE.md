# Remove the Ruflo test

No production provider, dependency, registry, service, or channel is changed.
Remove .github/workflows/ruflo-containment.yml and this skill directory to
remove the test. Remove .area51/diagnostics/ruflo only after retaining needed
evidence. GitHub destroys all test VMs, networks, volumes and snapshots with the
disposable hosted runner. For a manual disposable-host run, identify this test's
project and instance in report.json before deleting them and its image alias;
never use a wildcard against production Incus resources.
