// 只读查询本地 127.0.0.1 Antigravity ConversationService 当前是否有运行中的对话，避免自动重启打断正在执行的任务。
import http from 'node:http';
import https from 'node:https';

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1']);
const LIST_CONVERSATIONS_PATH = '/product.v1.ConversationService/ListConversations';
const ACTIVE_STATES = new Set(['RUN_STATE_RUNNING', 'RUN_STATE_CANCELLING']);

function parseLoopbackAddress(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  const trimmed = raw.trim();
  const normalized = /^https?:\/\//i.test(trimmed) ? trimmed : `http://${trimmed}`;
  try {
    const url = new URL(normalized);
    const rawHost = url.hostname.replace(/^\[|\]$/g, '').toLowerCase();
    const port = Number(url.port);
    if (!LOOPBACK_HOSTS.has(rawHost) || !Number.isInteger(port) || port <= 0 || port > 65535) {
      return null;
    }
    const hostname = rawHost === 'localhost' ? '127.0.0.1' : rawHost;
    return { protocol: url.protocol, hostname, port };
  } catch {
    return null;
  }
}

function callConversationService(target, csrfToken, body = {}, timeoutMs = 8000) {
  const payload = JSON.stringify(body);
  const mod = target.protocol === 'https:' ? https : http;
  return new Promise((resolve, reject) => {
    const req = mod.request(
      {
        hostname: target.hostname,
        port: target.port,
        path: LIST_CONVERSATIONS_PATH,
        method: 'POST',
        headers: {
          'Content-Type': 'application/json; charset=utf-8',
          'Content-Length': Buffer.byteLength(payload),
          'Connect-Protocol-Version': '1',
          'x-antigravity-csrf-token': csrfToken,
        },
        rejectUnauthorized: false,
      },
      (res) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          if ((res.statusCode || 500) >= 400) {
            return reject(new Error(`LS HTTP ${res.statusCode}`));
          }
          try {
            resolve(text ? JSON.parse(text) : {});
          } catch (error) {
            reject(error);
          }
        });
      },
    );
    req.setTimeout(timeoutMs, () => req.destroy(new Error('LS request timeout')));
    req.on('error', reject);
    req.end(payload);
  });
}

/**
 * 返回正在运行中的对话数量；环境变量缺失或接口不可达时返回 null。
 */
export async function countRunningSessions(env = process.env) {
  const target = parseLoopbackAddress(env.ANTIGRAVITY_LS_ADDRESS);
  const csrf = typeof env.ANTIGRAVITY_CSRF_TOKEN === 'string' ? env.ANTIGRAVITY_CSRF_TOKEN.trim() : '';
  if (!target || !csrf) return null;

  try {
    const res = await callConversationService(target, csrf, {
      pageSize: 20,
      includeArchived: false,
    });
    const list = Array.isArray(res?.conversations) ? res.conversations : [];
    let running = 0;
    for (const conv of list) {
      if (ACTIVE_STATES.has(conv?.state?.runState)) running += 1;
    }
    return running;
  } catch {
    return null;
  }
}
