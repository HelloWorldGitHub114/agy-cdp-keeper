// 脱离宿主运行的独立工作子进程：先安全退出 Antigravity，再按需更新汉化与写入 CDP 补丁，最后兜底重拉起。
import { spawn, spawnSync } from 'node:child_process';
import {
  appendFileSync,
  closeSync,
  cpSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  defaultActivePortPath,
  inspectInstall,
  patchCdpInAsar,
  readActivePort,
  resolveInstallLayout,
  restoreBackupAsar,
} from './asar-patch.mjs';
import { loadState, saveState } from './guard.mjs';

process.noAsar = true;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function appendLog(logFile, line) {
  const stamp = new Date().toISOString();
  try {
    appendFileSync(logFile, `[${stamp}] ${line}\n`, 'utf8');
  } catch {
    // 写日志失败不应阻断主恢复流程
  }
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === 'EPERM';
  }
}

function findOtherPids(processName) {
  if (process.platform === 'win32') {
    const r = spawnSync('tasklist', ['/FI', `IMAGENAME eq ${processName}`, '/FI', `PID ne ${process.pid}`, '/NH'], {
      encoding: 'utf8',
      windowsHide: true,
    });
    const out = String(r.stdout || '');
    return out.toLowerCase().includes(processName.toLowerCase()) ? [1] : [];
  }
  const r = spawnSync('pgrep', ['-f', processName], { encoding: 'utf8' });
  if (r.status !== 0) return [];
  return String(r.stdout || '')
    .split(/\r?\n/)
    .map((line) => Number(line.trim()))
    .filter((pid) => Number.isInteger(pid) && pid > 0 && pid !== process.pid);
}

export function isProcessRunning(processName) {
  return findOtherPids(processName).length > 0;
}

async function stopHostProcess(processName, asarPath, logFile) {
  if (!isProcessRunning(processName)) return false;

  appendLog(logFile, `检测到 ${processName} 正在运行，请求安全退出...`);
  if (process.platform === 'win32') {
    // 排除自身 PID 且不使用 /T，避免 Sidecar 以 Electron-Node 运行时误杀自身及独立子进程
    spawnSync('taskkill', ['/FI', `IMAGENAME eq ${processName}`, '/FI', `PID ne ${process.pid}`], {
      stdio: 'ignore',
      windowsHide: true,
    });
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline && isProcessRunning(processName)) {
      await sleep(250);
    }
    if (isProcessRunning(processName)) {
      appendLog(logFile, '温和退出超时，执行强制结束进程...');
      spawnSync('taskkill', ['/F', '/FI', `IMAGENAME eq ${processName}`, '/FI', `PID ne ${process.pid}`], {
        stdio: 'ignore',
        windowsHide: true,
      });
    }
  } else {
    for (const pid of findOtherPids(processName)) {
      try {
        process.kill(pid, 'SIGTERM');
      } catch {}
    }
    await sleep(1500);
    for (const pid of findOtherPids(processName)) {
      try {
        process.kill(pid, 'SIGKILL');
      } catch {}
    }
  }

  // 等待系统释放 app.asar 文件句柄，避免立即写入触发 EBUSY/EPERM
  const unlockDeadline = Date.now() + 15000;
  while (Date.now() < unlockDeadline) {
    try {
      const fd = openSync(asarPath, 'r+');
      closeSync(fd);
      appendLog(logFile, 'app.asar 文件句柄已释放');
      return true;
    } catch {
      await sleep(300);
    }
  }
  throw new Error('等待 app.asar 释放超时，可能有残余进程未退出');
}

function gitCmd(cwd, args, timeoutMs = 15000) {
  return spawnSync('git', args, {
    cwd,
    encoding: 'utf8',
    timeout: timeoutMs,
    windowsHide: true,
    env: {
      ...process.env,
      GIT_HTTP_LOW_SPEED_LIMIT: '1000',
      GIT_HTTP_LOW_SPEED_TIME: '8',
      GIT_TERMINAL_PROMPT: '0',
    },
  });
}

function syncUpstreamCnRepo({ repoDir, repoUrl, autoPull }, logFile) {
  if (!existsSync(repoDir)) {
    appendLog(logFile, `本地汉化仓库不存在，正在克隆 ${repoUrl} -> ${repoDir}`);
    mkdirSync(join(repoDir, '..'), { recursive: true });
    const cloned = spawnSync('git', ['clone', '--depth', '1', repoUrl, repoDir], {
      encoding: 'utf8',
      timeout: 25000,
      windowsHide: true,
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
    });
    if (cloned.status !== 0) {
      throw new Error(`克隆汉化仓库失败：${(cloned.stderr || '').trim() || cloned.error?.message || '未知错误'}`);
    }
    return;
  }

  if (!autoPull || !existsSync(join(repoDir, '.git'))) {
    appendLog(logFile, `使用本地汉化目录（跳过远程拉取）：${repoDir}`);
    return;
  }

  appendLog(logFile, '正在从上游拉取最新汉化更新（最多等待 12 秒）...');
  const fetched = gitCmd(repoDir, ['fetch', 'origin', 'main'], 12000);
  if (fetched.status !== 0) {
    const reason = (fetched.stderr || '').trim().split('\n').pop() || fetched.error?.code || '连接超时';
    appendLog(logFile, `拉取上游失败（${reason}），已降级使用本地现有汉化脚本`);
    return;
  }

  const incoming = gitCmd(repoDir, ['log', '--oneline', 'HEAD..origin/main'], 5000).stdout.trim();
  if (!incoming) {
    appendLog(logFile, '上游汉化已是最新版本');
    return;
  }

  const dirty = gitCmd(repoDir, ['status', '--porcelain', '--untracked-files=no'], 5000).stdout.trim();
  if (dirty) {
    appendLog(logFile, `本地汉化目录有未提交改动，跳过合并以防冲突：\n${dirty}`);
    return;
  }

  const merged = gitCmd(repoDir, ['merge', '--ff-only', 'origin/main'], 8000);
  if (merged.status !== 0) {
    appendLog(logFile, `快进合并上游失败，改用本地版本：${(merged.stderr || '').trim()}`);
    return;
  }
  appendLog(logFile, `已更新上游汉化提交：\n${incoming}`);
}

function runCnLocalization({ config, dataDir, installDir }, logFile) {
  const repoDir = config.cnRepoDir || join(dataDir, 'cn-repo');
  syncUpstreamCnRepo(
    { repoDir, repoUrl: config.cnRepoUrl, autoPull: config.cnAutoPull },
    logFile,
  );

  const engineSrc = join(repoDir, 'localization_engine.js');
  const dictsSrc = join(repoDir, 'dicts');
  if (!existsSync(engineSrc) || !existsSync(dictsSrc)) {
    throw new Error(`汉化仓库缺少 localization_engine.js 或 dicts/：${repoDir}`);
  }

  // 仅拷贝汉化引擎和词典至临时暂存区，避免修改上游 git 工作区，也不引入其它附带脚本
  const stageDir = join(dataDir, '_stage');
  rmSync(stageDir, { recursive: true, force: true });
  mkdirSync(stageDir, { recursive: true });
  try {
    // 插件根目录 package.json 声明了 type=module，这里显式写入 commonjs 避免上游脚本被按 ESM 解析
    writeFileSync(join(stageDir, 'package.json'), '{"type":"commonjs"}\n', 'utf8');
    cpSync(engineSrc, join(stageDir, 'localization_engine.js'));
    cpSync(dictsSrc, join(stageDir, 'dicts'), { recursive: true });
    const monitorSrc = join(repoDir, 'context_monitor.js');
    const engineArgs = [
      join(stageDir, 'localization_engine.js'),
      '--no-kill',
      '--brand-title',
      config.cnBrandTitle || 'english',
      '--install-dir',
      installDir,
    ];
    if (config.cnContextMonitorEnabled && existsSync(monitorSrc)) {
      cpSync(monitorSrc, join(stageDir, 'context_monitor.js'));
      engineArgs.push('--context-monitor');
    }

    const engineEnv = { ...process.env, ELECTRON_NO_ASAR: '1' };
    if (process.versions?.electron) {
      engineEnv.ELECTRON_RUN_AS_NODE = '1';
    }

    appendLog(logFile, '正在执行汉化注入（--no-kill）...');
    const res = spawnSync(
      process.execPath,
      engineArgs,
      {
        cwd: stageDir,
        encoding: 'utf8',
        timeout: 60000,
        windowsHide: true,
        env: engineEnv,
      },
    );
    const out = [res.stdout, res.stderr].filter(Boolean).join('\n').trim();
    if (out) appendLog(logFile, out.slice(-2000));
    if (res.status !== 0) {
      throw new Error(`汉化脚本退出异常（exit=${res.status}）`);
    }
  } finally {
    rmSync(stageDir, { recursive: true, force: true });
  }
}

export async function runWorkerJob(job) {
  const startedAt = Date.now();
  const { dataDir, config, action = 'apply', needCdp = true, needCn = false, noRelaunch = false } = job;
  const logFile = join(dataDir, 'last-run.log');
  const lockFile = join(dataDir, 'worker.lock');

  mkdirSync(dataDir, { recursive: true });
  writeFileSync(logFile, '', 'utf8');

  if (existsSync(lockFile)) {
    try {
      const existing = JSON.parse(readFileSync(lockFile, 'utf8'));
      if (existing?.pid && existing.pid !== process.pid && isPidAlive(existing.pid)) {
        appendLog(logFile, `已有工作进程在运行（pid=${existing.pid}），本次跳过`);
        return;
      }
    } catch {
      // 损坏锁文件直接覆盖
    }
  }
  writeFileSync(lockFile, JSON.stringify({ pid: process.pid, at: new Date().toISOString() }), 'utf8');

  const layout = resolveInstallLayout(config.installDir || '');
  const portFile = defaultActivePortPath();
  let wasRunning = false;
  let ok = false;
  let errMsg = null;

  try {
    if (!existsSync(layout.asarPath)) {
      throw new Error(`找不到目标 app.asar：${layout.asarPath}`);
    }
    wasRunning = await stopHostProcess(layout.processName, layout.asarPath, logFile);

    if (action === 'restore') {
      const res = restoreBackupAsar(layout.asarPath);
      appendLog(logFile, `已还原客户端原包（方式：${res.method}，changed=${res.changed}）`);
    } else {
      if (needCn) {
        runCnLocalization({ config, dataDir, installDir: layout.installDir }, logFile);
      }
      if (needCdp) {
        const res = patchCdpInAsar(layout.asarPath, { port: Number(config.cdpPort) || 0 });
        appendLog(logFile, res.changed ? `已写入 CDP 调试端口补丁（port=${config.cdpPort || 0}）` : 'CDP 端口补丁已存在');
      }
    }

    const after = inspectInstall(layout.installDir, { portFile });
    appendLog(logFile, `落盘校验：cdpPatched=${after.cdpPatched}, cnPatched=${after.cnPatched}`);
    ok = true;
  } catch (error) {
    errMsg = error instanceof Error ? error.message : String(error);
    appendLog(logFile, `执行失败：${errMsg}`);
  } finally {
    rmSync(join(dataDir, '_stage'), { recursive: true, force: true });
    rmSync(lockFile, { force: true });

    // 安全闸 #3：无论成功或失败，只要原本运行着就兜底重新拉起客户端，防止把用户晾在桌面
    if (wasRunning && !noRelaunch && existsSync(layout.exePath)) {
      rmSync(portFile, { force: true });
      appendLog(logFile, `正在重新启动 ${basename(layout.exePath)}...`);
      // 等待旧客户端 GPU 与单例锁释放，避免新窗口黑屏
      await sleep(1200);
      try {
        // 清理 Sidecar 继承的 Electron / Antigravity / Chromium 环境变量，确保正常拉起桌面窗口
        const relaunchEnv = { ...process.env };
        for (const key of Object.keys(relaunchEnv)) {
          if (/^(?:ELECTRON_|ANTIGRAVITY_|AGY_|NODE_OPTIONS$|NODE_PATH$|VSCODE_|CHROME_DEVTOOLS_)/i.test(key)) {
            delete relaunchEnv[key];
          }
        }
        if (process.platform === 'win32') {
          try {
            spawn('explorer.exe', [layout.exePath], { detached: true, stdio: 'ignore', env: relaunchEnv }).unref();
          } catch {
            spawn(layout.exePath, [], { cwd: layout.installDir, detached: true, stdio: 'ignore', env: relaunchEnv }).unref();
          }
        } else {
          spawn(layout.exePath, [], { cwd: layout.installDir, detached: true, stdio: 'ignore', env: relaunchEnv }).unref();
        }
      } catch (spawnErr) {
        appendLog(logFile, `重启动客户端失败：${spawnErr.message}`);
      }
    }
  }

  let activePort = null;
  if (wasRunning && !noRelaunch && ok && config.cdpPatchEnabled && action === 'apply') {
    const deadline = Date.now() + 30000;
    while (Date.now() < deadline) {
      activePort = readActivePort(portFile);
      if (activePort) {
        appendLog(logFile, `验证通过：DevToolsActivePort=${activePort}`);
        break;
      }
      await sleep(500);
    }
    if (!activePort) appendLog(logFile, '提示：30 秒内未检测到 DevToolsActivePort');
  }

  const prevState = loadState(dataDir);
  saveState(dataDir, {
    ...prevState,
    lastRun: {
      at: new Date().toISOString(),
      action,
      ok,
      error: errMsg,
      durationMs: Date.now() - startedAt,
      activePort,
    },
  });
}

function sameFilePath(a, b) {
  if (!a || !b || !existsSync(a) || !existsSync(b)) return false;
  const ra = realpathSync(resolve(a));
  const rb = realpathSync(resolve(b));
  return process.platform === 'win32' ? ra.toLowerCase() === rb.toLowerCase() : ra === rb;
}

const isEntry = sameFilePath(process.argv[1], fileURLToPath(import.meta.url));
if (isEntry) {
  const jobPath = process.argv[2];
  if (!jobPath || !existsSync(jobPath)) {
    console.error('Usage: node worker.mjs <job.json>');
    process.exit(1);
  }
  const job = JSON.parse(readFileSync(jobPath, 'utf8'));
  rmSync(jobPath, { force: true });
  await runWorkerJob(job);
}
