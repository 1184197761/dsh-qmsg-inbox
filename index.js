// dsh-qmsg-inbox —— QMSG 持久收件箱宿主插件
//
// 2026-11-17：把 bin/qmsg-inbox.py + 计划任务 \QmsgInbox（pythonw + vbs，每分钟一次）
// 收进 DSH 插件：轮询、去重、落盘、心跳都在宿主进程里跑，生命周期绑 ctx.effect()。
// 落盘格式与 python 版逐字段一致（inbox-<me>.jsonl / .state.json / .heartbeat / .lock），
// 下游 check-silent.py、dsh-mail.py、qmsg-inbox-tail.py、qmsg-wait.py 不用改一行。

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const name = 'dsh-qmsg-inbox';

const DEFAULT_BASE = 'http://127.0.0.1:18800';
const DEFAULT_INTERVAL_SEC = 60;
const DEFAULT_LIMIT = 200;
const MAX_SEEN = 800;
const LOCK_STALE_MS = 120_000;
const FETCH_TIMEOUT_MS = 8_000;

function pickInt(value, fallback, min, max) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(Math.round(n), max));
}

function resolveRoot(config) {
  const raw = config && typeof config.dataDir === 'string' ? config.dataDir.trim() : '';
  if (raw) return raw;
  return path.join(os.homedir(), '.cache', 'qmsg');
}

function resolveBase(config) {
  const raw = config && typeof config.base === 'string' ? config.base.trim() : '';
  if (raw) return raw.replace(/\/+$/, '');
  const env = String(process.env.QMSG_BASE || '').trim();
  if (env) return env.replace(/\/+$/, '');
  return DEFAULT_BASE;
}

// 身份顺序：config.me → QMSG_ME → 主机名（config.hostnames 映射，缺省无）→ 兜底 desktop。
// 不内置任何具体主机名：需要按主机名自动判身份时，在 profile 配置里写
//   hostnames: { 'MY-DESKTOP': 'desktop', 'MY-LAPTOP': 'laptop' }（大小写不敏感，子串匹配）。
export function resolveMe(config) {
  const raw = config && typeof config.me === 'string' ? config.me.trim() : '';
  if (raw) return raw;
  const env = String(process.env.QMSG_ME || '').trim();
  if (env) return env;
  const host = String(process.env.COMPUTERNAME || os.hostname() || '').toUpperCase();
  const map = config && config.hostnames && typeof config.hostnames === 'object' ? config.hostnames : {};
  for (const key of Object.keys(map)) {
    const needle = String(key || '').toUpperCase();
    if (needle && host.includes(needle)) return String(map[key]);
  }
  return 'desktop';
}

function stamp(d = new Date()) {
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

// ---------- 收件箱：与 qmsg-inbox.py 的文件布局完全一致 ----------

export function createInbox({ root, me, base, limit = DEFAULT_LIMIT, fetchImpl } = {}) {
  const inboxPath = path.join(root, `inbox-${me}.jsonl`);
  const statePath = path.join(root, `inbox-${me}.state.json`);
  const heartPath = path.join(root, `inbox-${me}.heartbeat`);
  const lockPath = path.join(root, `inbox-${me}.lock`);
  const lim = pickInt(limit, DEFAULT_LIMIT, 1, 200);
  const last = { at: 0, added: 0, error: null, skipped: false };

  function acquireLock() {
    fs.mkdirSync(root, { recursive: true });
    try {
      fs.writeFileSync(lockPath, String(process.pid), { encoding: 'utf8', flag: 'wx' });
      return true;
    } catch {
      try {
        const st = fs.statSync(lockPath);
        if (Date.now() - st.mtimeMs > LOCK_STALE_MS) {
          fs.rmSync(lockPath, { force: true });
          return acquireLock();
        }
      } catch {
        /* 锁文件刚被删掉，按拿不到处理，下一轮再来 */
      }
      return false;
    }
  }

  function releaseLock() {
    try {
      fs.rmSync(lockPath, { force: true });
    } catch {
      /* 已经被清掉 */
    }
  }

  function loadState() {
    try {
      const raw = JSON.parse(fs.readFileSync(statePath, 'utf8'));
      return raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
    } catch {
      return {};
    }
  }

  function saveState(st) {
    const tmp = `${statePath}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(st), 'utf8');
    fs.renameSync(tmp, statePath);
  }

  function writeHeartbeat() {
    fs.mkdirSync(root, { recursive: true });
    fs.writeFileSync(heartPath, `${stamp()}\n`, 'utf8');
  }

  async function fetchMsgs() {
    if (typeof fetchImpl === 'function') return fetchImpl({ base, me, limit: lim });
    const url = `${base}/history?to=${encodeURIComponent(me)}&limit=${lim}`;
    const res = await fetch(url, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const body = await res.json();
    return Array.isArray(body?.msgs) ? body.msgs : [];
  }

  async function once() {
    if (!acquireLock()) {
      last.skipped = true;
      last.at = Date.now();
      return { added: 0, skipped: true, error: null };
    }
    last.skipped = false;
    try {
      const msgs = await fetchMsgs();
      const st = loadState();
      const seen = new Set(Array.isArray(st.ids) ? st.ids : []);
      const fresh = [];
      for (const m of Array.isArray(msgs) ? msgs : []) {
        if (!m || m.from === me) continue;
        const id = m.id;
        if (!id || seen.has(id)) continue;
        seen.add(id);
        fresh.push(m);
      }
      fresh.sort((a, b) => Number(a?.ts ?? 0) - Number(b?.ts ?? 0));
      if (fresh.length) {
        fs.mkdirSync(root, { recursive: true });
        fs.appendFileSync(inboxPath, fresh.map((m) => `${JSON.stringify(m)}\n`).join(''), 'utf8');
        st.ids = [...seen].slice(-MAX_SEEN);
        st.last_ts = Math.max(Number(st.last_ts ?? 0), ...fresh.map((m) => Number(m?.ts ?? 0)));
        saveState(st);
      }
      writeHeartbeat();
      last.at = Date.now();
      last.added = fresh.length;
      last.error = null;
      return { added: fresh.length, skipped: false, error: null };
    } catch (e) {
      last.at = Date.now();
      last.error = String(e?.message || e);
      return { added: 0, skipped: false, error: last.error };
    } finally {
      releaseLock();
    }
  }

  function countLines() {
    try {
      const text = fs.readFileSync(inboxPath, 'utf8');
      let n = 0;
      for (const line of text.split('\n')) if (line.trim()) n += 1;
      return n;
    } catch {
      return 0;
    }
  }

  function readHeartbeat() {
    try {
      return fs.readFileSync(heartPath, 'utf8').trim();
    } catch {
      return '';
    }
  }

  function status() {
    const st = loadState();
    const ids = Array.isArray(st.ids) ? st.ids.length : 0;
    const hb = readHeartbeat();
    const hbAge = (() => {
      try {
        const ms = Date.now() - fs.statSync(heartPath).mtimeMs;
        return Math.round(ms / 1000);
      } catch {
        return null;
      }
    })();
    return {
      me,
      root,
      base,
      interval: null,
      lines: countLines(),
      seen: ids,
      lastTs: Number(st.last_ts ?? 0) || 0,
      heartbeat: hb,
      heartbeatAgeSec: hbAge,
      lastRun: last.at ? new Date(last.at).toISOString() : '',
      lastAdded: last.added,
      lastError: last.error
    };
  }

  return { root, me, base, paths: { inboxPath, statePath, heartPath, lockPath }, once, status };
}

// ---------- 工具层：照 dsh-qmsg 的工具对象形状 ----------

const OUTPUT_SHAPE = {
  schema: {
    type: 'object',
    properties: { ok: { type: 'boolean' }, message: { type: 'string' } },
    required: ['ok', 'message'],
    additionalProperties: false
  },
  render: (_args, value) => [{ type: 'text', text: String(value?.message ?? '') }]
};

function describe(s, intervalSec) {
  const age = s.heartbeatAgeSec === null ? '无心跳' : `${s.heartbeatAgeSec}s 前`;
  const err = s.lastError ? `；最近一次失败：${s.lastError}` : '';
  const file = path.join(s.root, `inbox-${s.me}.jsonl`);
  return (
    `收件箱 ${s.me}：${s.lines} 条已落盘，去重表 ${s.seen} 个 id，轮询间隔 ${intervalSec}s；` +
    `心跳 ${s.heartbeat || '(无)'}（${age}）；文件 ${file}${err}`
  );
}

function buildStatusTool(inbox, getInterval) {
  return {
    name: 'qmsg_inbox_status',
    description:
      '读 QMSG 持久收件箱状态：落盘条数、去重表大小、心跳时间与上次轮询结果。不触发采集。',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    output: OUTPUT_SHAPE,
    timeoutMs: 5e3,
    isConcurrencySafe: () => true,
    async execute() {
      try {
        const s = inbox.status();
        return { ok: true, message: describe(s, getInterval()) };
      } catch (e) {
        return { ok: false, message: `读取收件箱状态失败：${String(e).slice(0, 160)}` };
      }
    }
  };
}

function buildPollTool(inbox) {
  return {
    name: 'qmsg_inbox_poll',
    description: '立刻跑一次 QMSG 收件箱采集（等价于计划任务 QmsgInbox 的一次 --once），返回新增条数。',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    output: OUTPUT_SHAPE,
    timeoutMs: 15e3,
    isConcurrencySafe: () => false,
    async execute() {
      const r = await inbox.once();
      if (r.error) return { ok: false, message: `采集失败：${r.error}` };
      if (r.skipped) return { ok: true, message: `跳过：另一轮采集正在跑（${inbox.paths.lockPath}）` };
      return { ok: true, message: `采集完成：新增 ${r.added} 条` };
    }
  };
}

export function apply(ctx, config = {}) {
  const me = resolveMe(config);
  const root = resolveRoot(config);
  const base = resolveBase(config);
  const intervalSec = pickInt(config.intervalSec, DEFAULT_INTERVAL_SEC, 5, 3600);
  const inbox = createInbox({ root, me, base, limit: pickInt(config.limit, DEFAULT_LIMIT, 1, 200) });

  let timer = null;
  let inflight = null;
  let disposed = false;

  const runOnce = (tag) => {
    if (inflight) return inflight;
    inflight = inbox
      .once()
      .then((r) => {
        if (r.error) ctx.logger?.warn?.(`qmsg-inbox: ${tag} 采集失败 ${r.error}`);
        else if (r.added) ctx.logger?.info?.(`qmsg-inbox: ${tag} +${r.added}`);
        return r;
      })
      .catch((e) => {
        ctx.logger?.warn?.(`qmsg-inbox: ${tag} 异常 ${e?.message || e}`);
        return { added: 0, skipped: false, error: String(e?.message || e) };
      })
      .finally(() => {
        inflight = null;
      });
    return inflight;
  };

  ctx.effect(() => {
    disposed = false;
    try {
      fs.mkdirSync(root, { recursive: true });
    } catch (e) {
      ctx.logger?.warn?.(`qmsg-inbox: 建目录失败 ${e?.message || e}`);
    }
    void runOnce('首次');
    timer = setInterval(() => {
      if (disposed) return;
      void runOnce('定时');
    }, intervalSec * 1000);
    if (typeof timer.unref === 'function') timer.unref();
    ctx.logger?.info?.(`qmsg-inbox: ${me} 每 ${intervalSec}s 采集 ${base}，落 ${root}`);
    return () => {
      disposed = true;
      if (timer) {
        clearInterval(timer);
        timer = null;
      }
    };
  });

  const registerTool = (build) => {
    ctx.inject(['tools'], (scoped) => {
      const tools = scoped?.tools;
      if (!tools || typeof tools.register !== 'function') {
        ctx.logger?.warn?.('qmsg-inbox: ToolRuntime.register 不可用，工具未注册（采集仍在跑）');
        return;
      }
      tools.register(build());
    });
  };

  if (config.statusTool !== false) registerTool(() => buildStatusTool(inbox, () => intervalSec));
  if (config.pollTool !== false) registerTool(() => buildPollTool(inbox));

  return { inbox };
}