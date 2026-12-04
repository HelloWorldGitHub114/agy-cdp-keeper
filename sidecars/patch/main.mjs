// AGY Auto Patch Sidecar 主入口：仅监听 127.0.0.1，负责状态检测、UI 服务、CSRF 保护与更新后自动恢复触发。
import { spawn } from 'node:child_process';
import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { defaultActivePortPath, inspectInstall } from './lib/asar-patch.mjs';
import { evaluateAutoTrigger, loadConfig, loadState, saveConfig, saveState } from './lib/guard.mjs';
import { countRunningSessions } from './lib/ls-activity.mjs';

process.noAsar = true;

const HERE = dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = resolve(HERE, '..', '..');
const WORKER_SCRIPT = join(HERE, 'lib', 'worker.mjs');
const UI_HTML_PATH = join(HERE, 'ui.html');

function safeEqualToken(expected, actual) {
  if (typeof actual !== 'string' || !expected || actual.length !== expected.length) return false;
  return timingSafeEqual(Buffer.from(expected), Buffer.from(actual));
}

function isAllowedOrigin(originHeader) {
  if (originHeader === undefined || originHeader === '') return true;
  const raw = String(originHeader).trim();
  const lower = raw.toLowerCase();
  if (lower === 'null' || lower.startsWith('vscode-webview://') || lower.startsWith('plugin://')) {
    return true;
  }
  try {
    const u = new URL(raw);
    return (
      (u.protocol === 'http:' || u.protocol === 'https:') &&
      (u.hostname === '127.0.0.1' || u.hostname === 'localhost' || u.hostname === '[::1]')
    );
  } catch {
    return false;
  }
}

function buildCorsHeaders(originHeader) {
  if (!originHeader || !isAllowedOrigin(originHeader)) return {};
  return {
    'Access-Control-Allow-Origin': String(originHeader),
    'Access-Control-Allow-Headers': 'Content-Type, X-Sidecar-Token',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    Vary: 'Origin',
  };
}

async function readJsonBody(req, maxBytes = 64 * 1024) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > maxBytes) throw new Error('请求体过大');
    chunks.push(chunk);
  }
  const text = Buffer.concat(chunks).toString('utf8').trim();
  return text ? JSON.parse(text) : {};
}

function sendJson(res, status, data, originHeader) {
  const payload = JSON.stringify(data);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    ...buildCorsHeaders(originHeader),
  });
  res.end(payload);
}

function readTailLog(dataDir, maxChars = 6000) {
  const logFile = join(dataDir, 'last-run.log');
  if (!existsSync(logFile)) return '';
  try {
    const txt = readFileSync(logFile, 'utf8');
    return txt.length > maxChars ? txt.slice(-maxChars) : txt;
  } catch {
    return '';
  }
}

function isWorkerBusy(dataDir) {
  const lockFile = join(dataDir, 'worker.lock');
  if (!existsSync(lockFile)) return false;
  try {
    const parsed = JSON.parse(readFileSync(lockFile, 'utf8'));
    if (!Number.isInteger(parsed?.pid)) return false;
    process.kill(parsed.pid, 0);
    return true;
  } catch (error) {
    return error?.code === 'EPERM';
  }
}

function spawnDetachedWorker(job) {
  const jobsDir = join(job.dataDir, 'jobs');
  mkdirSync(jobsDir, { recursive: true });
  const jobFile = join(jobsDir, `job-${Date.now()}-${randomUUID()}.json`);
  writeFileSync(jobFile, JSON.stringify(job), 'utf8');

  const child = spawn(process.execPath, [WORKER_SCRIPT, jobFile], {
    cwd: HERE,
    detached: true,
    windowsHide: true,
    stdio: 'ignore',
    env: { ...process.env, ELECTRON_NO_ASAR: '1' },
  });
  child.unref();
}

/**
 * 创建并启动本地 HTTP Sidecar 服务。
 */
export async function createPatchSidecarServer({
  dataDir = join(PLUGIN_ROOT, 'data'),
  port = Number(process.env.ANTIGRAVITY_SIDECAR_WEB_PORT || process.env.PORT || 0),
  autoCheck = true,
  installDirOverride,
  portFile = defaultActivePortPath(),
  hostToken = process.env.ANTIGRAVITY_SIDECAR_UI_TOKEN,
} = {}) {
  mkdirSync(dataDir, { recursive: true });
  const sidecarToken = randomBytes(24).toString('hex');
  const hostUiToken = String(hostToken || '').trim();
  const bootToken = hostUiToken || sidecarToken;
  const validTokens = [hostUiToken, sidecarToken].filter(Boolean);

  const buildSnapshot = async () => {
    const config = loadConfig(dataDir);
    const targetDir = installDirOverride !== undefined ? installDirOverride : config.installDir;
    const status = inspectInstall(targetDir, { portFile });
    const state = loadState(dataDir);
    const activeSessions = await countRunningSessions();
    const autoTrigger = evaluateAutoTrigger({ config, status, state, activeSessions });
    return {
      status,
      config,
      state,
      autoTrigger,
      activeSessions,
      lastLog: readTailLog(dataDir),
      workerBusy: isWorkerBusy(dataDir),
    };
  };

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    const path = url.pathname;
    const reqOrigin = req.headers.origin;

    if (req.method === 'OPTIONS') {
      if (reqOrigin && !isAllowedOrigin(reqOrigin)) {
        return sendJson(res, 403, { error: '禁止非本机 Origin 请求' });
      }
      res.writeHead(204, {
        'Access-Control-Allow-Origin': reqOrigin || '*',
        'Access-Control-Allow-Headers': 'Content-Type, X-Sidecar-Token',
        'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
        Vary: 'Origin',
      });
      res.end();
      return;
    }

    if (req.method === 'GET' && path === '/healthz') {
      return sendJson(res, 200, { ok: true, plugin: 'agy-cdp-keeper', pid: process.pid }, reqOrigin);
    }
    if (req.method === 'GET' && path === '/') {
      const freshHtml = readFileSync(UI_HTML_PATH, 'utf8').replace('__SIDECAR_TOKEN__', bootToken);
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store',
        ...buildCorsHeaders(reqOrigin),
      });
      res.end(freshHtml);
      return;
    }
    if (req.method === 'GET' && path === '/api/status') {
      try {
        return sendJson(res, 200, await buildSnapshot(), reqOrigin);
      } catch (error) {
        return sendJson(res, 500, { error: error instanceof Error ? error.message : String(error) }, reqOrigin);
      }
    }

    if (req.method === 'POST') {
      if (!isAllowedOrigin(reqOrigin)) {
        return sendJson(res, 403, { error: '禁止非本机 Origin 请求' });
      }
      const reqTok = typeof req.headers['x-sidecar-token'] === 'string' ? req.headers['x-sidecar-token'] : '';
      if (!validTokens.some((expected) => safeEqualToken(expected, reqTok))) {
        return sendJson(res, 403, { error: '缺少或无效的 X-Sidecar-Token' }, reqOrigin);
      }

      try {
        const body = await readJsonBody(req);
        if (path === '/api/config') {
          const saved = saveConfig(dataDir, body);
          return sendJson(res, 200, { ok: true, config: saved }, reqOrigin);
        }
        if (path === '/api/reset-fuse') {
          const next = saveState(dataDir, { lastAutoAttemptFingerprint: null, lastAutoAttemptAt: null });
          return sendJson(res, 200, { ok: true, state: next }, reqOrigin);
        }
        if (path === '/api/apply' || path === '/api/restore') {
          if (isWorkerBusy(dataDir)) {
            return sendJson(res, 409, { error: '已有恢复任务正在后台执行，请稍候' }, reqOrigin);
          }
          const config = loadConfig(dataDir);
          const action = path === '/api/restore' ? 'restore' : 'apply';
          const needCdp = action === 'apply' ? Boolean(config.cdpPatchEnabled) : false;
          const needCn = action === 'apply' ? Boolean(config.cnLocalizationEnabled) : false;
          if (action === 'apply' && !needCdp && !needCn) {
            return sendJson(res, 400, { error: '请先至少启用 CDP 调试端口或中文汉化中的一项' }, reqOrigin);
          }
          spawnDetachedWorker({ dataDir, config, action, needCdp, needCn });
          return sendJson(res, 202, { ok: true, started: true, action }, reqOrigin);
        }
        return sendJson(res, 404, { error: '未知接口' }, reqOrigin);
      } catch (error) {
        return sendJson(res, 400, { error: error instanceof Error ? error.message : String(error) }, reqOrigin);
      }
    }

    sendJson(res, 404, { error: 'Not Found' }, reqOrigin);
  });

  await new Promise((resolveListen, rejectListen) => {
    server.once('error', rejectListen);
    server.listen(port, '127.0.0.1', () => resolveListen());
  });

  const addr = server.address();
  const origin = `http://127.0.0.1:${typeof addr === 'object' && addr ? addr.port : port}`;
  const timers = new Set();

  if (autoCheck) {
    let retries = 0;
    const runCheck = async () => {
      try {
        if (isWorkerBusy(dataDir)) return;
        const snap = await buildSnapshot();
        const { autoTrigger, config, status } = snap;
        if (autoTrigger.shouldRun) {
          // 触发前先行写盘当前版本指纹，落实单版本熔断（失败后不反复重启）
          saveState(dataDir, {
            lastAutoAttemptFingerprint: status.fingerprint,
            lastAutoAttemptAt: new Date().toISOString(),
          });
          spawnDetachedWorker({
            dataDir,
            config,
            action: 'apply',
            needCdp: autoTrigger.needCdp,
            needCn: autoTrigger.needCn,
          });
          return;
        }
        if ((autoTrigger.reason === 'active-sessions' || autoTrigger.reason === 'ls-unavailable') && retries < 20) {
          retries += 1;
          const t = setTimeout(runCheck, 30000);
          t.unref?.();
          timers.add(t);
        }
      } catch {
        // 自动检测异常仅静默忽略，不影响宿主正常工作
      }
    };
    const bootTimer = setTimeout(runCheck, 4000);
    bootTimer.unref?.();
    timers.add(bootTimer);
  }

  return {
    origin,
    token: bootToken,
    server,
    close: () => {
      for (const t of timers) clearTimeout(t);
      timers.clear();
      return new Promise((resolveClose) => server.close(() => resolveClose()));
    },
  };
}

function sameFilePath(a, b) {
  if (!a || !b || !existsSync(a) || !existsSync(b)) return false;
  const ra = realpathSync(resolve(a));
  const rb = realpathSync(resolve(b));
  return process.platform === 'win32' ? ra.toLowerCase() === rb.toLowerCase() : ra === rb;
}

const isEntry = sameFilePath(process.argv[1], fileURLToPath(import.meta.url));

if (isEntry) {
  const instance = await createPatchSidecarServer();
  console.log(`[agy-cdp-keeper] listening on ${instance.origin} (pid=${process.pid})`);

  let stopping = false;
  const shutdown = (code = 0) => {
    if (stopping) return;
    stopping = true;
    instance.close().finally(() => process.exit(code));
  };

  process.once('SIGINT', () => shutdown(0));
  process.once('SIGTERM', () => shutdown(0));

  // 插件卸载删除 sidecar.json 后退出；磁盘代码更新后退出由 restart_policy=always 拉起新版本
  const manifestPath = join(HERE, 'sidecar.json');
  const dataDir = join(PLUGIN_ROOT, 'data');
  const watchedFiles = [
    join(HERE, 'main.mjs'),
    join(HERE, 'lib', 'asar-patch.mjs'),
    join(HERE, 'lib', 'guard.mjs'),
    join(HERE, 'lib', 'ls-activity.mjs'),
    join(HERE, 'lib', 'worker.mjs'),
  ];
  const initialMtime = new Map(
    watchedFiles.map((f) => {
      try {
        return [f, statSync(f).mtimeMs];
      } catch {
        return [f, 0];
      }
    }),
  );
  const orphanTimer = setInterval(() => {
    if (!existsSync(manifestPath)) {
      shutdown(0);
      return;
    }
    if (isWorkerBusy(dataDir)) return;
    for (const f of watchedFiles) {
      try {
        if (statSync(f).mtimeMs !== initialMtime.get(f)) {
          shutdown(1);
          return;
        }
      } catch {
        // 文件替换瞬间可能暂时缺失，下一轮再检查
      }
    }
  }, 5000);
  orphanTimer.unref?.();
}
