// Zero-dependency Electron ASAR 解析/重包与 Antigravity CDP 调试端口补丁模块。
// 仅在 dist/main.js 的 electron 引入锚点处写入单行 appendSwitch，可逆且不依赖特定快捷键或启动器。
import {
  copyFileSync,
  existsSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { Script } from 'node:vm';

// 关闭 Electron-Node 运行时对 .asar 路径的虚拟目录劫持，确保读写宿主 app.asar 走真实文件系统
process.noAsar = true;

export const CDP_MARK_START = '/*AGY_CDP_PORT*/';
export const CDP_MARK_END = '/*AGY_CDP_PORT_END*/';
export const CN_MARK_START = "'__ANTIGRAVITY_CHINESE_LOCALIZATION_START__';";

// 锚点必须早于 app ready 执行，appendSwitch('remote-debugging-port') 才能生效
const MAIN_ANCHOR = 'const electron_1 = require("electron");';
const CDP_BLOCK_RE = /\n?\/\*AGY_CDP_PORT\*\/[\s\S]*?\/\*AGY_CDP_PORT_END\*\//g;

const sha256 = (buf) => createHash('sha256').update(buf).digest('hex');

/**
 * 解析 Antigravity 默认安装目录（兼容用户传入覆盖路径）。
 */
export function resolveInstallLayout(overrideDir = '', env = process.env, platform = process.platform) {
  let installDir = typeof overrideDir === 'string' && overrideDir.trim() ? resolve(overrideDir.trim()) : '';

  if (platform === 'darwin') {
    const appDir = installDir || '/Applications/Antigravity.app';
    return {
      installDir: appDir,
      exePath: join(appDir, 'Contents', 'MacOS', 'Antigravity'),
      asarPath: join(appDir, 'Contents', 'Resources', 'app.asar'),
      versionPath: join(appDir, 'Contents', 'Resources', 'version'),
      processName: 'Antigravity',
    };
  }

  if (platform === 'linux') {
    if (!installDir) {
      const candidates = ['/usr/share/antigravity', '/opt/Antigravity', join(homedir(), '.local/share/antigravity')];
      installDir = candidates.find((p) => existsSync(join(p, 'resources', 'app.asar'))) || candidates[0];
    }
    return {
      installDir,
      exePath: join(installDir, 'antigravity'),
      asarPath: join(installDir, 'resources', 'app.asar'),
      versionPath: join(installDir, 'version'),
      processName: 'antigravity',
    };
  }

  // Windows 默认用户态安装路径（%LOCALAPPDATA%\Programs\antigravity）
  if (!installDir) {
    const localAppData = env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local');
    const programFiles = env.ProgramFiles || 'C:\\Program Files';
    const candidates = [
      join(localAppData, 'Programs', 'antigravity'),
      join(programFiles, 'Antigravity'),
    ];
    installDir = candidates.find((p) => existsSync(join(p, 'resources', 'app.asar'))) || candidates[0];
  }
  return {
    installDir,
    exePath: join(installDir, 'Antigravity.exe'),
    asarPath: join(installDir, 'resources', 'app.asar'),
    versionPath: join(installDir, 'version'),
    processName: 'Antigravity.exe',
  };
}

/**
 * 解析 Antigravity 运行时写入的 DevToolsActivePort 文件路径。
 */
export function defaultActivePortPath(env = process.env, platform = process.platform) {
  if (platform === 'darwin') {
    return join(homedir(), 'Library', 'Application Support', 'Antigravity', 'DevToolsActivePort');
  }
  if (platform === 'linux') {
    const cfg = env.XDG_CONFIG_HOME || join(homedir(), '.config');
    return join(cfg, 'Antigravity', 'DevToolsActivePort');
  }
  const appData = env.APPDATA || join(homedir(), 'AppData', 'Roaming');
  return join(appData, 'Antigravity', 'DevToolsActivePort');
}

/**
 * 读取当前活跃的 CDP 端口号（未开启或文件损坏时返回 null）。
 */
export function readActivePort(portFile = defaultActivePortPath()) {
  try {
    if (!existsSync(portFile)) return null;
    const firstLine = readFileSync(portFile, 'utf8').split(/\r?\n/)[0]?.trim();
    const port = Number(firstLine);
    return Number.isInteger(port) && port > 0 && port <= 65535 ? port : null;
  } catch {
    return null;
  }
}

/**
 * 解析 ASAR 二进制容器：16 字节头部 + JSON 文件目录 + 原始数据区。
 */
export function parseAsar(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 16) {
    throw new Error('无效的 ASAR 文件：长度不足 16 字节');
  }
  const headerSize = buf.readUInt32LE(4);
  const strLen = buf.readUInt32LE(12);
  if (16 + strLen > buf.length || 8 + headerSize > buf.length) {
    throw new Error('无效的 ASAR 头部偏移');
  }
  const header = JSON.parse(buf.toString('utf8', 16, 16 + strLen));
  return { header, data: buf.subarray(8 + headerSize) };
}

/**
 * 重新拼装 ASAR 二进制容器（按 4 字节边界填充 JSON 目录对齐）。
 */
export function buildAsar(header, data) {
  const json = Buffer.from(JSON.stringify(header), 'utf8');
  const pad = (4 - (json.length % 4)) % 4;
  const payload = 4 + json.length + pad;
  const head = Buffer.alloc(16 + json.length + pad);
  head.writeUInt32LE(4, 0);
  head.writeUInt32LE(payload + 4, 4);
  head.writeUInt32LE(payload, 8);
  head.writeUInt32LE(json.length, 12);
  json.copy(head, 16);
  return Buffer.concat([head, data]);
}

function findEntry(header, relPath) {
  const parts = String(relPath).replace(/\\/g, '/').split('/').filter(Boolean);
  let node = header?.files;
  for (let i = 0; i < parts.length; i += 1) {
    const part = parts[i];
    if (!node || typeof node !== 'object' || !(part in node)) return null;
    const item = node[part];
    if (i === parts.length - 1) return item;
    node = item.files;
  }
  return null;
}

/**
 * 从已解析的 ASAR 中按相对路径读取文件内容（返回 UTF-8 字符串，不存在则返回 null）。
 */
export function readAsarFile(parsed, relPath) {
  const entry = findEntry(parsed.header, relPath);
  if (!entry || entry.offset === undefined || typeof entry.size !== 'number') return null;
  const start = Number(entry.offset);
  if (!Number.isFinite(start) || start < 0 || start + entry.size > parsed.data.length) return null;
  return parsed.data.subarray(start, start + entry.size).toString('utf8');
}

function readMainEntry(asarPath) {
  const parsed = parseAsar(readFileSync(asarPath));
  const entry = findEntry(parsed.header, 'dist/main.js');
  if (!entry || entry.offset === undefined) {
    throw new Error('app.asar 中找不到 dist/main.js，可能不是支持的 Antigravity 版本');
  }
  const src = readAsarFile(parsed, 'dist/main.js');
  if (src === null) throw new Error('dist/main.js 数据区范围无效');
  return { ...parsed, entry, src };
}

// 仅把改写后的 dist/main.js 追加到数据区末尾，避免重算其它文件偏移与误伤 unpacked 索引
function rewriteMainJs(asarPath, nextSrc) {
  const { header, data, entry } = readMainEntry(asarPath);
  const body = Buffer.from(nextSrc, 'utf8');
  const blockSize = entry.integrity?.blockSize || 4194304;
  entry.offset = String(data.length);
  entry.size = body.length;
  if (entry.integrity) {
    const blocks = [];
    for (let i = 0; i < body.length; i += blockSize) {
      blocks.push(sha256(body.subarray(i, i + blockSize)));
    }
    entry.integrity = { algorithm: 'SHA256', hash: sha256(body), blockSize, blocks };
  }
  new Script(nextSrc); // 写入前做一次 JS 语法预检
  const out = buildAsar(header, Buffer.concat([data, body]));
  const tmp = `${asarPath}.cdp.tmp`;
  writeFileSync(tmp, out);
  try {
    const verify = parseAsar(readFileSync(tmp));
    const checkEntry = findEntry(verify.header, 'dist/main.js');
    if (!checkEntry) throw new Error('临时 ASAR 校验缺少 dist/main.js');
    const back = verify.data.subarray(Number(checkEntry.offset), Number(checkEntry.offset) + checkEntry.size);
    if (!back.equals(body)) throw new Error('写入校验不一致');
    renameSync(tmp, asarPath);
  } catch (error) {
    rmSync(tmp, { force: true });
    if (error?.code === 'EBUSY' || error?.code === 'EPERM') {
      throw new Error('app.asar 仍被占用，请完全退出 Antigravity 后重试');
    }
    throw error;
  }
}

/**
 * 检验当前 Antigravity 安装目录与 app.asar 的补丁及汉化状态（纯只读）。
 */
export function inspectInstall(overrideDir = '', { portFile = defaultActivePortPath(), env = process.env, platform = process.platform } = {}) {
  const layout = resolveInstallLayout(overrideDir, env, platform);
  const asarExists = existsSync(layout.asarPath);
  const hasBackup = existsSync(`${layout.asarPath}.bak`);
  const activePort = readActivePort(portFile);

  let version = null;
  try {
    if (existsSync(layout.versionPath)) {
      version = readFileSync(layout.versionPath, 'utf8').trim() || null;
    }
  } catch {
    version = null;
  }

  if (!asarExists) {
    return {
      ...layout,
      version,
      exists: false,
      size: 0,
      mtimeMs: 0,
      fingerprint: null,
      anchorOk: false,
      cdpPatched: false,
      cdpPort: null,
      cnPatched: false,
      hasBackup,
      activePort,
    };
  }

  const st = statSync(layout.asarPath);
  const parsed = parseAsar(readFileSync(layout.asarPath));
  const mainSrc = readAsarFile(parsed, 'dist/main.js') || '';
  const preloadSrc = readAsarFile(parsed, 'dist/preload.js') || '';

  const baseMain = mainSrc.replace(CDP_BLOCK_RE, '');
  const firstIdx = baseMain.indexOf(MAIN_ANCHOR);
  const anchorOk = firstIdx >= 0 && firstIdx === baseMain.lastIndexOf(MAIN_ANCHOR);
  const cdpPatched = mainSrc.includes(CDP_MARK_START);
  const portMatch = mainSrc.match(/appendSwitch\('remote-debugging-port','(\d+)'\)/);
  const cdpPort = portMatch ? Number(portMatch[1]) : null;
  const cnPatched = preloadSrc.includes(CN_MARK_START);
  const fingerprint = `${version || 'unknown'}:${st.size}:${Math.trunc(st.mtimeMs)}`;

  return {
    ...layout,
    version,
    exists: true,
    size: st.size,
    mtimeMs: Math.trunc(st.mtimeMs),
    fingerprint,
    anchorOk,
    cdpPatched,
    cdpPort,
    cnPatched,
    hasBackup,
    activePort,
  };
}

/**
 * 向 app.asar 的 dist/main.js 写入（或幂等更新）CDP 调试端口开关。
 */
export function patchCdpInAsar(asarPath, { port = 0 } = {}) {
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error('CDP 端口必须是 0 到 65535 的整数');
  }
  const { src } = readMainEntry(asarPath);
  const base = src.replace(CDP_BLOCK_RE, '');
  const at = base.indexOf(MAIN_ANCHOR);
  if (at < 0 || at !== base.lastIndexOf(MAIN_ANCHOR)) {
    throw new Error('主进程入口锚点已失效或不再唯一，请先适配新版 Antigravity');
  }
  const block = `${CDP_MARK_START}if(!electron_1.app.commandLine.hasSwitch('remote-debugging-port')){electron_1.app.commandLine.appendSwitch('remote-debugging-port','${port}');}${CDP_MARK_END}`;
  const next = `${base.slice(0, at + MAIN_ANCHOR.length)}\n${block}${base.slice(at + MAIN_ANCHOR.length)}`;
  if (next === src) return { changed: false };
  rewriteMainJs(asarPath, next);
  return { changed: true };
}

/**
 * 从 app.asar 的 dist/main.js 移除 CDP 调试端口补丁。
 */
export function unpatchCdpInAsar(asarPath) {
  const { src } = readMainEntry(asarPath);
  const next = src.replace(CDP_BLOCK_RE, '');
  if (next === src) return { changed: false };
  rewriteMainJs(asarPath, next);
  return { changed: true };
}

/**
 * 优先使用 app.asar.bak 还原官方原包；无备份时仅移除本插件的 CDP 补丁。
 */
export function restoreBackupAsar(asarPath) {
  const bakPath = `${asarPath}.bak`;
  if (existsSync(bakPath)) {
    const tmp = `${asarPath}.restore.tmp`;
    copyFileSync(bakPath, tmp);
    try {
      parseAsar(readFileSync(tmp));
      renameSync(tmp, asarPath);
      rmSync(bakPath, { force: true });
      return { method: 'backup', changed: true };
    } catch (error) {
      rmSync(tmp, { force: true });
      throw error;
    }
  }
  const res = unpatchCdpInAsar(asarPath);
  return { method: 'unpatch', changed: res.changed };
}
