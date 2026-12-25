import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  buildAsar,
  inspectInstall,
  patchCdpInAsar,
  restoreBackupAsar,
  unpatchCdpInAsar,
} from '../sidecars/patch/lib/asar-patch.mjs';
import { evaluateAutoTrigger, loadConfig, saveConfig } from '../sidecars/patch/lib/guard.mjs';
import { countRunningSessions } from '../sidecars/patch/lib/ls-activity.mjs';
import { createPatchSidecarServer } from '../sidecars/patch/main.mjs';

const sha256 = (b) => createHash('sha256').update(b).digest('hex');

function createSyntheticInstall(root, { mainSrc, version = '44.9.1', withBak = false } = {}) {
  const resDir = join(root, 'resources');
  mkdirSync(resDir, { recursive: true });
  writeFileSync(join(root, 'version'), `${version}\n`, 'utf8');
  writeFileSync(join(root, 'Antigravity.exe'), '', 'utf8');

  const mainBuf = Buffer.from(mainSrc, 'utf8');
  const header = {
    files: {
      dist: {
        files: {
          'main.js': {
            offset: '0',
            size: mainBuf.length,
            integrity: { algorithm: 'SHA256', hash: sha256(mainBuf), blockSize: 4194304, blocks: [sha256(mainBuf)] },
          },
        },
      },
    },
  };
  const asarPath = join(resDir, 'app.asar');
  const rawAsar = buildAsar(header, mainBuf);
  writeFileSync(asarPath, rawAsar);
  if (withBak) writeFileSync(`${asarPath}.bak`, rawAsar);
  return { asarPath };
}

test('synthetic ASAR patch, idempotency, unpatch, backup restore, and anchor checks', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-asar-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const validMain = 'const electron_1 = require("electron");\nconsole.log("boot");\n';
  const instA = join(dir, 'app-a');
  const { asarPath } = createSyntheticInstall(instA, { mainSrc: validMain, withBak: true });

  const before = inspectInstall(instA, { portFile: join(dir, 'missing-port') });
  assert.equal(before.exists, true);
  assert.equal(before.version, '44.9.1');
  assert.equal(before.anchorOk, true);
  assert.equal(before.cdpPatched, false);
  assert.equal(before.hasBackup, true);

  // 首次写入 CDP 补丁 + 幂等重跑
  const r1 = patchCdpInAsar(asarPath, { port: 9229 });
  assert.equal(r1.changed, true);
  const patched = inspectInstall(instA, { portFile: join(dir, 'missing-port') });
  assert.equal(patched.cdpPatched, true);
  assert.equal(patched.cdpPort, 9229);
  assert.equal(patched.anchorOk, true);

  const r2 = patchCdpInAsar(asarPath, { port: 9229 });
  assert.equal(r2.changed, false);

  // 仅移除 CDP 补丁
  const u1 = unpatchCdpInAsar(asarPath);
  assert.equal(u1.changed, true);
  assert.equal(inspectInstall(instA).cdpPatched, false);

  // 带 .bak 还原应恢复原包并移除 .bak
  patchCdpInAsar(asarPath, { port: 0 });
  const restBak = restoreBackupAsar(asarPath);
  assert.equal(restBak.method, 'backup');
  const afterRestore = inspectInstall(instA);
  assert.equal(afterRestore.cdpPatched, false);
  assert.equal(afterRestore.hasBackup, false);

  // 缺失或重复锚点必须显式报错拒绝写入
  const instBad = join(dir, 'app-bad');
  const { asarPath: badAsar } = createSyntheticInstall(instBad, { mainSrc: 'console.log("no anchor");\n' });
  assert.equal(inspectInstall(instBad).anchorOk, false);
  assert.throws(() => patchCdpInAsar(badAsar, { port: 0 }), /锚点/);

  const instDup = join(dir, 'app-dup');
  const { asarPath: dupAsar } = createSyntheticInstall(instDup, {
    mainSrc: 'const electron_1 = require("electron");\nconst electron_1 = require("electron");\n',
  });
  assert.equal(inspectInstall(instDup).anchorOk, false);
  assert.throws(() => patchCdpInAsar(dupAsar, { port: 0 }), /锚点/);
});

test('evaluateAutoTrigger enforces opt-in, fuse, active-sessions, and anchor checks', () => {
  const baseStatus = {
    exists: true,
    anchorOk: true,
    cdpPatched: false,
    fingerprint: '44.9.1:1000:1700000',
  };

  assert.equal(
    evaluateAutoTrigger({
      config: { autoApplyOnUpdate: false, cdpPatchEnabled: true },
      status: baseStatus,
      state: {},
    }).reason,
    'disabled',
  );

  const cdpReady = evaluateAutoTrigger({
    config: { autoApplyOnUpdate: true, cdpPatchEnabled: true },
    status: baseStatus,
    state: {},
    activeSessions: 0,
  });
  assert.deepEqual(cdpReady, { shouldRun: true, reason: 'ready', needCdp: true });

  assert.equal(
    evaluateAutoTrigger({
      config: { autoApplyOnUpdate: true, cdpPatchEnabled: true },
      status: { ...baseStatus, cdpPatched: true },
      state: {},
      activeSessions: 0,
    }).reason,
    'already-applied',
  );

  assert.equal(
    evaluateAutoTrigger({
      config: { autoApplyOnUpdate: true, cdpPatchEnabled: true },
      status: { ...baseStatus, anchorOk: false },
      state: {},
      activeSessions: 0,
    }).reason,
    'anchor-missing',
  );

  // 对话避让（运行中或检测不可达均不自动打断）
  assert.equal(
    evaluateAutoTrigger({
      config: { autoApplyOnUpdate: true, cdpPatchEnabled: true },
      status: baseStatus,
      state: {},
      activeSessions: 2,
    }).reason,
    'active-sessions',
  );
  assert.equal(
    evaluateAutoTrigger({
      config: { autoApplyOnUpdate: true, cdpPatchEnabled: true },
      status: baseStatus,
      state: {},
      activeSessions: null,
    }).reason,
    'ls-unavailable',
  );

  // 同指纹熔断；新版本指纹解锁
  assert.equal(
    evaluateAutoTrigger({
      config: { autoApplyOnUpdate: true, cdpPatchEnabled: true },
      status: baseStatus,
      state: { lastAutoAttemptFingerprint: '44.9.1:1000:1700000' },
      activeSessions: 0,
    }).reason,
    'fuse-tripped',
  );

  const nextVersion = evaluateAutoTrigger({
    config: { autoApplyOnUpdate: true, cdpPatchEnabled: true },
    status: { ...baseStatus, fingerprint: '44.9.2:1024:1700999' },
    state: { lastAutoAttemptFingerprint: '44.9.1:1000:1700000' },
    activeSessions: 0,
  });
  assert.equal(nextVersion.shouldRun, true);
  assert.equal(nextVersion.needCdp, true);
});

test('loadConfig and saveConfig smoothly ignore unknown legacy keys', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-legacy-cfg-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  writeFileSync(
    join(dir, 'config.json'),
    JSON.stringify({
      schema: 1,
      cdpPatchEnabled: true,
      cdpPort: 9222,
      autoApplyOnUpdate: true,
      installDir: '',
      legacyUnusedFlag: true,
    }),
    'utf8',
  );

  const loaded = loadConfig(dir);
  assert.deepEqual(loaded, {
    schema: 1,
    cdpPatchEnabled: true,
    cdpPort: 9222,
    autoApplyOnUpdate: true,
    installDir: '',
  });

  saveConfig(dir, { cdpPort: 0 });
  const persisted = JSON.parse(readFileSync(join(dir, 'config.json'), 'utf8'));
  assert.equal('legacyUnusedFlag' in persisted, false);
  assert.equal(persisted.cdpPort, 0);
  assert.equal(persisted.autoApplyOnUpdate, true);
});

test('sidecar HTTP server enforces X-Sidecar-Token CSRF guard and persists config', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-sidecar-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const instDir = join(dir, 'app');
  createSyntheticInstall(instDir, { mainSrc: 'const electron_1 = require("electron");\n' });
  const dataDir = join(dir, 'data');

  const srv = await createPatchSidecarServer({
    dataDir,
    port: 0,
    autoCheck: false,
    installDirOverride: instDir,
    portFile: join(dir, 'DevToolsActivePort'),
  });
  t.after(() => srv.close());

  const health = await fetch(`${srv.origin}/healthz`).then((r) => r.json());
  assert.equal(health.ok, true);
  assert.equal(health.plugin, 'agy-cdp-keeper');

  const statusRes = await fetch(`${srv.origin}/api/status`).then((r) => r.json());
  assert.equal(statusRes.status.version, '44.9.1');
  assert.equal(statusRes.config.autoApplyOnUpdate, false);

  // OPTIONS 预检需放行并携带 CORS 响应头
  const preflightRes = await fetch(`${srv.origin}/api/config`, {
    method: 'OPTIONS',
    headers: { Origin: 'null' },
  });
  assert.equal(preflightRes.status, 204);
  assert.equal(preflightRes.headers.get('access-control-allow-origin'), 'null');
  assert.ok(preflightRes.headers.get('access-control-allow-headers')?.includes('X-Sidecar-Token'));

  // 缺令牌 / 错令牌必须返回 403
  const missingTok = await fetch(`${srv.origin}/api/config`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ autoApplyOnUpdate: true }),
  });
  assert.equal(missingTok.status, 403);

  const badOrigin = await fetch(`${srv.origin}/api/config`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Sidecar-Token': srv.token,
      Origin: 'https://evil.example',
    },
    body: JSON.stringify({ autoApplyOnUpdate: true }),
  });
  assert.equal(badOrigin.status, 403);

  // 沙箱 iframe 的 Origin: null 配合有效令牌应放行，并持久保存字段
  const savedRes = await fetch(`${srv.origin}/api/config`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Sidecar-Token': srv.token,
      Origin: 'null',
    },
    body: JSON.stringify({
      cdpPatchEnabled: true,
      cdpPort: 9229,
      autoApplyOnUpdate: true,
    }),
  });
  assert.equal(savedRes.status, 200);
  const savedJson = await savedRes.json();
  assert.equal(savedJson.config.autoApplyOnUpdate, true);
  assert.equal(savedJson.config.cdpPort, 9229);

  const persisted = JSON.parse(readFileSync(join(dataDir, 'config.json'), 'utf8'));
  assert.equal(persisted.cdpPort, 9229);
  assert.equal(persisted.autoApplyOnUpdate, true);
});

test('ui.html contains no personal paths or save button and includes bilingual controls', () => {
  const uiPath = join(dirname(fileURLToPath(import.meta.url)), '..', 'sidecars', 'patch', 'ui.html');
  const html = readFileSync(uiPath, 'utf8');
  assert.equal(/Tools|wsx|[A-Za-z]:\\/i.test(html), false);
  assert.equal(html.includes('save-btn'), false);
  assert.equal(html.includes('resolveToken'), true);
  assert.equal(html.includes('lang-btn'), true);
  assert.equal(html.includes('Apply & Restart'), true);
});

test('sidecar server injects host UI token into HTML and authorizes POST with it', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-host-tok-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const instDir = join(dir, 'app');
  createSyntheticInstall(instDir, { mainSrc: 'const electron_1 = require("electron");\n' });
  const srv = await createPatchSidecarServer({
    dataDir: join(dir, 'data'),
    port: 0,
    autoCheck: false,
    installDirOverride: instDir,
    portFile: join(dir, 'DevToolsActivePort'),
    hostToken: 'host-ui-token-xyz',
  });
  t.after(() => srv.close());

  assert.equal(srv.token, 'host-ui-token-xyz');
  const html = await fetch(`${srv.origin}/`).then((r) => r.text());
  assert.equal(html.includes("const TOKEN = 'host-ui-token-xyz';"), true);

  const resetRes = await fetch(`${srv.origin}/api/reset-fuse`, {
    method: 'POST',
    headers: { 'X-Sidecar-Token': 'host-ui-token-xyz' },
  });
  assert.equal(resetRes.status, 200);
});

test('countRunningSessions queries ConversationService/ListConversations over HTTP', async (t) => {
  const srv = http.createServer((req, res) => {
    assert.equal(req.url, '/product.v1.ConversationService/ListConversations');
    assert.equal(req.headers['x-antigravity-csrf-token'], 'test-csrf');
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(
      JSON.stringify({
        conversations: [
          { id: 'c1', state: { runState: 'RUN_STATE_RUNNING' } },
          { id: 'c2', state: { runState: 'RUN_STATE_IDLE' } },
          { id: 'c3', state: { runState: 'RUN_STATE_CANCELLING' } },
        ],
      }),
    );
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  t.after(() => new Promise((r) => srv.close(r)));

  const port = srv.address().port;
  const count = await countRunningSessions({
    ANTIGRAVITY_LS_ADDRESS: `127.0.0.1:${port}`,
    ANTIGRAVITY_CSRF_TOKEN: 'test-csrf',
  });
  assert.equal(count, 2);
});
