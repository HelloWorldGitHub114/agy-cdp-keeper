#!/usr/bin/env node
// AGY CDP Keeper 本地安装、卸载、状态检查与只读预检工具。
import { cpSync, existsSync, mkdirSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { inspectInstall } from './sidecars/patch/lib/asar-patch.mjs';
import { evaluateAutoTrigger, loadConfig, loadState } from './sidecars/patch/lib/guard.mjs';

const REPO_ROOT = dirname(fileURLToPath(import.meta.url));
const PLUGIN_NAME = 'agy-cdp-keeper';
const COPY_ITEMS = ['package.json', 'plugin.json', 'LICENSE', 'README.md', 'README.zh-CN.md', 'assets', 'sidecars'];

export function resolvePluginTargetDir(home = homedir()) {
  return join(home, '.gemini', 'config', 'plugins', PLUGIN_NAME);
}

function cmdInstall() {
  const targetDir = resolvePluginTargetDir();
  mkdirSync(targetDir, { recursive: true });
  for (const item of COPY_ITEMS) {
    const src = join(REPO_ROOT, item);
    if (existsSync(src)) {
      cpSync(src, join(targetDir, item), { recursive: true, force: true });
    }
  }
  console.log(`已安装 ${PLUGIN_NAME} 至：${targetDir}`);
  console.log('完全退出并重新打开 Antigravity 即可启用后台侧栏与自动保活检测。');
}

function cmdUninstall() {
  const targetDir = resolvePluginTargetDir();
  if (!existsSync(targetDir)) {
    console.log(`未检测到已安装的 ${PLUGIN_NAME}：${targetDir}`);
    return;
  }
  rmSync(targetDir, { recursive: true, force: true });
  console.log(`已彻底卸载并清理：${targetDir}`);
}

function resolveInspectionDataDir() {
  const liveDir = join(resolvePluginTargetDir(), 'data');
  if (existsSync(liveDir)) return liveDir;
  return join(REPO_ROOT, 'data');
}

function cmdStatus(dryRun = false) {
  const targetDir = resolvePluginTargetDir();
  const dataDir = resolveInspectionDataDir();
  const config = loadConfig(dataDir);
  const state = loadState(dataDir);
  const status = inspectInstall(config.installDir || '');
  const autoTrigger = evaluateAutoTrigger({ config, status, state, activeSessions: 0 });
  console.log(
    JSON.stringify(
      {
        mode: dryRun ? 'dry-run' : 'status',
        pluginInstalled: existsSync(join(targetDir, 'plugin.json')),
        pluginDir: targetDir,
        status,
        config,
        state,
        autoTrigger,
      },
      null,
      2,
    ),
  );
}

const isEntry = process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));
if (isEntry) {
  const cmd = (process.argv[2] || 'status').toLowerCase();
  if (cmd === 'install') cmdInstall();
  else if (cmd === 'uninstall') cmdUninstall();
  else if (cmd === 'dry-run') cmdStatus(true);
  else if (cmd === 'status') cmdStatus(false);
  else {
    console.error('用法：node manage.mjs <install|uninstall|status|dry-run>');
    process.exit(1);
  }
}
