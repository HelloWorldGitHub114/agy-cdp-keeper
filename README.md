# AGY CDP Keeper

[中文文档 (`README.zh-CN.md`)](./README.zh-CN.md)

**AGY CDP Keeper** is a lightweight, zero-dependency Antigravity plugin that automatically keeps the local Chrome DevTools Protocol (CDP) debugging port enabled across Antigravity client updates.

## Why It Exists

Antigravity desktop updates overwrite `resources/app.asar` and omit `--remote-debugging-port` by default. Any plugin relying on local CDP (`DevToolsActivePort`) stops working after silent updates—and command-line shortcut flags alone do not cover direct executable launches, self-update relaunches, or alternate launchers.

**AGY CDP Keeper** runs a passive loopback sidecar (`restart_policy: "always"`). When an unpatched `app.asar` is detected, it can either prompt you in the sidebar or automatically trigger a detached worker to:

1. Close Antigravity safely and wait for `app.asar` file locks to clear.
2. Inject a minimal `appendSwitch('remote-debugging-port', '<port>')` guard into `dist/main.js` with recalculated SHA-256 ASAR block integrity.
3. Relaunch Antigravity cleanly in the `finally` block regardless of success or failure, then verify `DevToolsActivePort`.

## Safety Guardrails

- **Opt-In Auto-Apply**: Automatic re-patching after updates is disabled by default (`autoApplyOnUpdate: false`).
- **Single-Version Fuse**: Records `lastAutoAttemptFingerprint` (`version:size:mtimeMs`) before spawning the worker. If a new Antigravity version fails to patch cleanly, auto-relaunch stops immediately after 1 attempt until reset or manually retried.
- **Active Conversation Avoidance**: Checks local `ConversationService/ListConversations` and defers automatic restart while any conversation is actively running.
- **Reversible & Portable**: All config and state live inside `<plugin>/data/`. Restore official `app.asar` via the sidebar button (`app.asar.bak` or clean patch removal), and remove the plugin folder to uninstall completely.

## Local CLI

```bash
node manage.mjs install     # Install into ~/.gemini/config/plugins/agy-cdp-keeper
node manage.mjs status      # Inspect current install, config, and patch status
node manage.mjs dry-run     # Read-only preflight check against Antigravity app.asar
node manage.mjs uninstall   # Cleanly remove plugin directory
npm test                    # Run unit tests
```
