// 便携配置、运行状态读写与更新自动触发三道安全闸门。
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

export const DEFAULT_CONFIG = Object.freeze({
  schema: 1,
  cdpPatchEnabled: true,
  cdpPort: 0,
  autoApplyOnUpdate: false,
  installDir: '',
});

const SYNC_WAIT_CELL = new Int32Array(new SharedArrayBuffer(4));

function isTransientRenameError(error) {
  const code = error?.code;
  return code === 'EPERM' || code === 'EACCES' || code === 'EBUSY';
}

/**
 * 原子写入 JSON 文件（写临时文件后重命名，Windows 下对瞬时文件锁做短暂重试）。
 */
export function writeJsonAtomicSync(filePath, data) {
  const dir = dirname(filePath);
  mkdirSync(dir, { recursive: true });
  const tmp = `${filePath}.${process.pid}.${randomUUID()}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
  try {
    const maxAttempts = process.platform === 'win32' ? 6 : 1;
    for (let attempt = 0; ; attempt += 1) {
      try {
        renameSync(tmp, filePath);
        return;
      } catch (error) {
        if (attempt + 1 < maxAttempts && isTransientRenameError(error)) {
          Atomics.wait(SYNC_WAIT_CELL, 0, 0, 5 * (attempt + 1));
          continue;
        }
        throw error;
      }
    }
  } finally {
    rmSync(tmp, { force: true });
  }
}

function readJsonSafe(filePath, fallback) {
  try {
    if (!existsSync(filePath)) return fallback;
    const parsed = JSON.parse(readFileSync(filePath, 'utf8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : fallback;
  } catch {
    return fallback;
  }
}

/**
 * 校验并规范化外部传入或磁盘读取的配置项。
 */
export function sanitizeConfig(raw = {}, base = DEFAULT_CONFIG) {
  const input = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const portRaw = input.cdpPort !== undefined ? Number(input.cdpPort) : base.cdpPort;
  const cdpPort = Number.isInteger(portRaw) && portRaw >= 0 && portRaw <= 65535 ? portRaw : base.cdpPort;

  return {
    schema: 1,
    cdpPatchEnabled:
      typeof input.cdpPatchEnabled === 'boolean' ? input.cdpPatchEnabled : Boolean(base.cdpPatchEnabled),
    cdpPort,
    autoApplyOnUpdate:
      typeof input.autoApplyOnUpdate === 'boolean' ? input.autoApplyOnUpdate : Boolean(base.autoApplyOnUpdate),
    installDir: typeof input.installDir === 'string' ? input.installDir.trim() : String(base.installDir || ''),
  };
}

export function configFilePath(dataDir) {
  return join(dataDir, 'config.json');
}

export function stateFilePath(dataDir) {
  return join(dataDir, 'state.json');
}

export function loadConfig(dataDir) {
  const raw = readJsonSafe(configFilePath(dataDir), {});
  return sanitizeConfig(raw, DEFAULT_CONFIG);
}

export function saveConfig(dataDir, nextConfig) {
  const clean = sanitizeConfig(nextConfig, loadConfig(dataDir));
  writeJsonAtomicSync(configFilePath(dataDir), clean);
  return clean;
}

export function loadState(dataDir) {
  const raw = readJsonSafe(stateFilePath(dataDir), {});
  return {
    schema: 1,
    lastAutoAttemptFingerprint:
      typeof raw.lastAutoAttemptFingerprint === 'string' ? raw.lastAutoAttemptFingerprint : null,
    lastAutoAttemptAt: typeof raw.lastAutoAttemptAt === 'string' ? raw.lastAutoAttemptAt : null,
    lastRun: raw.lastRun && typeof raw.lastRun === 'object' ? raw.lastRun : null,
  };
}

export function saveState(dataDir, patch) {
  const next = { ...loadState(dataDir), ...patch, schema: 1 };
  writeJsonAtomicSync(stateFilePath(dataDir), next);
  return next;
}

/**
 * 评估更新后是否满足全部 3 道安全闸门并应当自动拉起打补丁流程：
 * 1) 用户已明确开启 autoApplyOnUpdate 且确实存在缺失项；
 * 2) 当前 app.asar 指纹尚未触发过自动尝试（单版本熔断）；
 * 3) 当前没有正在运行的 AI 对话（避免打断工作）。
 */
export function evaluateAutoTrigger({ config, status, state, activeSessions = 0 }) {
  const needCdp = Boolean(config?.cdpPatchEnabled && !status?.cdpPatched);

  if (!config?.autoApplyOnUpdate) {
    return { shouldRun: false, reason: 'disabled', needCdp };
  }
  if (!status?.exists) {
    return { shouldRun: false, reason: 'missing-install', needCdp };
  }
  if (!needCdp) {
    return { shouldRun: false, reason: 'already-applied', needCdp };
  }
  if (state?.lastAutoAttemptFingerprint && state.lastAutoAttemptFingerprint === status.fingerprint) {
    return { shouldRun: false, reason: 'fuse-tripped', needCdp };
  }
  if (typeof activeSessions !== 'number') {
    return { shouldRun: false, reason: 'ls-unavailable', needCdp };
  }
  if (activeSessions > 0) {
    return { shouldRun: false, reason: 'active-sessions', needCdp };
  }
  if (!status.anchorOk) {
    return { shouldRun: false, reason: 'anchor-missing', needCdp };
  }
  return { shouldRun: true, reason: 'ready', needCdp };
}
