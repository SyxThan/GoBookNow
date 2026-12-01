# Playwright Windows TCP fix

`playwright-core@1.63.0.patch` backports the default Chromium feature entry from
[Playwright PR #43605](https://github.com/microsoft/playwright/pull/43605)
([upstream issue #43545](https://github.com/microsoft/playwright/issues/43545)).
Windows TCP port randomization can produce `ERR_NO_BUFFER_SPACE` while loading
application chunks. Both failing visual CI traces showed that error before
hydration; running one worker alone did not eliminate it.

The patch adds `TcpPortRandomizationWin` to the existing disabled-feature list
in the published Chromium and Electron runtime bundles. It retains every other
default feature and keeps Playwright 1.63.0 and Chromium 153.0.8010.12, matching
the reviewed screenshot environment. Application code, screenshot baselines,
assertions, tolerances and timeouts are unchanged.

pnpm applies the exact-version patch through `patchedDependencies` and verifies
its hash in the lockfile during `pnpm install --frozen-lockfile`. The patch file
uses LF on every platform through `.gitattributes`.

When upgrading Playwright, check the installed default feature list against the
upstream fix and remove this backport once the package includes it. Review any
Chromium rendering changes through the normal visual baseline workflow.
