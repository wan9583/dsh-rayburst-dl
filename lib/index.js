/**
 * dsh-rayburst-dl — host 半边
 *
 * 一套底座，两个面：
 *   1) 三个 AI 工具：rayburst_download / rayburst_status / rayburst_wait
 *   2) 一条 /api/raydl.* 通道，给左侧栏「下载」面板用
 *
 * 所有下载都交给本机 Rayburst（aria2-next）执行：
 *   读 aria2.conf 拿 RPC 端口与密钥 → 端口不通就拉起 rayburst.exe → JSON-RPC
 */

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import Module from 'node:module';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

export const name = 'rayburst-dl';
export const inject = ['tools', 'connection'];

/* ------------------------------------------------------------------ 配置 */

const CONFIG_PATH = path.join(os.homedir(), '.dsh', 'rayburst-dl.json');
const DEBUG_LOG = path.join(os.homedir(), '.dsh', 'rayburst-dl-debug.log');
const DEBUG_ENABLED = process.env.DSH_RAYBURST_DL_DEBUG === '1';

function debugLog(message) {
  if (!DEBUG_ENABLED) return;
  try {
    fs.appendFileSync(DEBUG_LOG, `[${new Date().toISOString()}] ${message}\n`);
  } catch {
    /* 日志写不进去不影响主流程 */
  }
}

/** 探针：host 是否跑在 Electron 主进程里（能拿 session 就能劫持所有下载）。 */
function probeElectron() {
  debugLog(`process.versions.electron=${process.versions?.electron || 'none'} type=${process.type || 'none'} mainModule=${typeof process.mainModule?.require}`);
  try {
    const nodeRequire = Module.createRequire(import.meta.url);
    const electron = nodeRequire('electron');
    const keys = electron && typeof electron === 'object' ? Object.keys(electron).slice(0, 12) : [];
    debugLog(`electron 可用: keys=${keys.join(',')}`);
    return electron;
  } catch (error) {
    debugLog(`require('electron') 失败: ${error?.message || error}`);
  }
  try {
    const loader = process.mainModule?.require ?? Module._load;
    const electron = loader('electron');
    debugLog(`electron 经 mainModule 可用: ${typeof electron}`);
    return electron;
  } catch (error) {
    debugLog(`mainModule 取 electron 失败: ${error?.message || error}`);
    return null;
  }
}

const DEFAULT_CONFIG = Object.freeze({
  rpcUrl: '',
  secret: '',
  dir: '',
  autoStart: true,
  exePath: '',
  clickIntercept: true,
  extensions: 'zip,7z,rar,tar,gz,xz,zst,iso,exe,msi,dmg,pkg,deb,rpm,apk,ipa,pdf,epub,mobi,azw3,mp4,mkv,avi,mov,flac,wav,img,bin,jar,torrent',
});

let config = { ...DEFAULT_CONFIG };

function loadConfig() {
  try {
    const raw = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
    config = { ...DEFAULT_CONFIG, ...raw };
  } catch {
    config = { ...DEFAULT_CONFIG };
  }
  return config;
}

function saveConfig(patch) {
  config = { ...config, ...patch };
  try {
    fs.mkdirSync(path.dirname(CONFIG_PATH), { recursive: true });
    fs.writeFileSync(CONFIG_PATH, JSON.stringify(config, null, 2), 'utf8');
  } catch (error) {
    return { ok: false, message: `配置保存失败：${error.message}` };
  }
  return { ok: true };
}

loadConfig();

/* ---------------------------------------------------- aria2.conf 与 RPC */

function confCandidates() {
  const list = [];
  if (process.env.DSH_RAYBURST_CONF) list.push(process.env.DSH_RAYBURST_CONF);
  const local = process.env.LOCALAPPDATA || '';
  const roaming = process.env.APPDATA || '';
  if (local) list.push(path.join(local, 'dev.aninsomniacy.rayburst', 'engine', 'aria2.conf'));
  if (roaming) list.push(path.join(roaming, 'dev.aninsomniacy.rayburst', 'engine', 'aria2.conf'));
  list.push(path.join(os.homedir(), '.config', 'rayburst', 'aria2.conf'));
  return list;
}

function readConf(file) {
  const map = new Map();
  try {
    for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
      const text = line.trim();
      if (!text || text.startsWith('#')) continue;
      const at = text.indexOf('=');
      if (at < 1) continue;
      map.set(text.slice(0, at).trim(), text.slice(at + 1).trim());
    }
  } catch {
    /* 读不到就当空表 */
  }
  return map;
}

const DEFAULT_RPC_URL = 'http://127.0.0.1:29000/jsonrpc';

function resolveRpc() {
  if (config.rpcUrl && config.secret) {
    return { url: config.rpcUrl, secret: config.secret, port: portOf(config.rpcUrl), source: 'config' };
  }
  for (const file of confCandidates()) {
    if (!fs.existsSync(file)) continue;
    const conf = readConf(file);
    const port = conf.get('rpc-listen-port') || '29000';
    const secret = conf.get('rpc-secret') || '';
    return {
      url: config.rpcUrl || `http://127.0.0.1:${port}/jsonrpc`,
      secret: config.secret || secret,
      port: Number(port),
      confFile: file,
      confDir: conf.get('dir') || '',
      source: 'aria2.conf',
    };
  }
  return {
    url: config.rpcUrl || DEFAULT_RPC_URL,
    secret: config.secret || '',
    port: portOf(config.rpcUrl || DEFAULT_RPC_URL),
    source: 'default',
  };
}

function portOf(url) {
  try {
    return Number(new URL(url).port || 80);
  } catch {
    return 0;
  }
}

function rpcCall(rpc, method, params = [], timeoutMs = 15000) {
  const body = {
    jsonrpc: '2.0',
    id: 'dsh-rayburst-dl',
    method: `aria2.${method}`,
    params: [rpc.secret ? `token:${rpc.secret}` : '', ...params].filter((item, index) => index > 0 || item),
  };
  return fetch(rpc.url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  })
    .then(async (response) => {
      const text = await response.text();
      let parsed;
      try {
        parsed = JSON.parse(text);
      } catch {
        throw new Error(`Rayburst RPC 返回了非 JSON 内容（HTTP ${response.status}）`);
      }
      if (parsed.error) {
        const error = new Error(parsed.error.message || 'Rayburst RPC 报错');
        error.aria2Code = parsed.error.code;
        throw error;
      }
      return parsed.result;
    })
    .catch((error) => {
      if (error.aria2Code) throw error;
      if (error.name === 'TimeoutError') throw new Error(`Rayburst RPC 超时（${rpc.url}）`);
      throw new Error(`连不上 Rayburst（${rpc.url}）：${error.message}`);
    });
}

/* ---------------------------------------------------------- 拉起与探测 */

function probePort(port, timeoutMs = 700) {
  return new Promise((resolve) => {
    if (!port) return resolve(false);
    const socket = net.connect({ host: '127.0.0.1', port });
    const done = (ok) => {
      socket.destroy();
      resolve(ok);
    };
    socket.setTimeout(timeoutMs);
    socket.once('connect', () => done(true));
    socket.once('timeout', () => done(false));
    socket.once('error', () => done(false));
  });
}

function exeCandidates() {
  const list = [];
  if (config.exePath) list.push(config.exePath);
  const local = process.env.LOCALAPPDATA || '';
  if (local) {
    list.push(path.join(local, 'Programs', 'rayburst', 'rayburst.exe'));
    list.push(path.join(local, 'Programs', 'Rayburst', 'Rayburst.exe'));
  }
  const programFiles = process.env.ProgramFiles || '';
  if (programFiles) list.push(path.join(programFiles, 'Rayburst', 'Rayburst.exe'));
  const programFilesX86 = process.env['ProgramFiles(x86)'] || '';
  if (programFilesX86) list.push(path.join(programFilesX86, 'Rayburst', 'Rayburst.exe'));
  return list;
}
function findExe() {
  return exeCandidates().find((file) => {
    try {
      return fs.existsSync(file);
    } catch {
      return false;
    }
  });
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * 保证 RPC 可达。端口不通且允许自动拉起时，启动 rayburst.exe 并轮询。
 * 返回 { rpc, started } —— started 表示这次是我们拉起来的。
 */
async function ensureRunning({ autoStart = config.autoStart, waitMs = 30000 } = {}) {
  const rpc = resolveRpc();
  if (await probePort(rpc.port)) return { rpc, started: false };

  if (!autoStart) {
    throw new Error(`Rayburst 没在跑（端口 ${rpc.port} 不通），也没有开启自动拉起。先打开 Rayburst 再试。`);
  }

  const exe = findExe();
  if (!exe) {
    throw new Error(
      'Rayburst 没在跑，也找不到 rayburst.exe。请在插件设置里填一下 Rayburst 程序路径（exePath）。',
    );
  }

  try {
    const child = spawn(exe, [], { detached: true, stdio: 'ignore', windowsHide: false });
    child.unref();
  } catch (error) {
    throw new Error(`拉起 Rayburst 失败：${error.message}`);
  }

  const deadline = Date.now() + Math.max(3000, waitMs);
  while (Date.now() < deadline) {
    await sleep(500);
    if (await probePort(rpc.port)) return { rpc, started: true };
  }
  throw new Error(`Rayburst 已尝试启动，但 ${Math.round(waitMs / 1000)} 秒内端口 ${rpc.port} 仍不通。`);
}

/* -------------------------------------------------------------- 任务视图 */

const STATUS_KEYS = ['gid', 'status', 'completedLength', 'totalLength', 'downloadSpeed', 'errorMessage', 'files'];

function fileNameOf(files) {
  if (!Array.isArray(files) || !files.length) return '';
  const first = files[0];
  if (!first || typeof first !== 'object') return '';
  const filePath = typeof first.path === 'string' ? first.path : '';
  if (filePath) return path.basename(filePath);
  const uris = Array.isArray(first.uris) ? first.uris : [];
  const uri = uris[0] && typeof uris[0].uri === 'string' ? uris[0].uri : '';
  if (!uri) return '';
  try {
    return decodeURIComponent(new URL(uri).pathname.split('/').filter(Boolean).pop() || '');
  } catch {
    return '';
  }
}

function toTask(status) {
  if (!status || typeof status !== 'object') return null;
  const task = {
    gid: String(status.gid || ''),
    status: String(status.status || 'unknown'),
    bytes: Number(status.completedLength || 0),
    total: Number(status.totalLength || 0),
    speed: Number(status.downloadSpeed || 0),
    name: fileNameOf(status.files),
    dir: typeof status.dir === 'string' ? status.dir : '',
    error: typeof status.errorMessage === 'string' ? status.errorMessage : '',
  };
  if (task.total > 0 && task.status === 'complete') task.bytes = task.total;
  return task;
}

function describeTask(task) {
  const percent = task.total > 0 ? Math.floor((task.bytes / task.total) * 100) : 0;
  const size = `${formatBytes(task.bytes)} / ${formatBytes(task.total)}`;
  const speed = task.speed > 0 ? ` · ${formatBytes(task.speed)}/s` : '';
  const label = { active: '下载中', waiting: '排队中', paused: '已暂停', complete: '已完成', error: '失败', removed: '已移除' }[task.status] || task.status;
  return `${task.name || task.gid} — ${label} ${percent}%（${size}${speed}）`;
}

function formatBytes(value) {
  const n = Number(value || 0);
  if (n < 1024) return `${n} B`;
  if (n < 1024 ** 2) return `${(n / 1024).toFixed(1)} KB`;
  if (n < 1024 ** 3) return `${(n / 1024 ** 2).toFixed(1)} MB`;
  return `${(n / 1024 ** 3).toFixed(2)} GB`;
}

async function listTasks(rpc, limit = 50) {
  const [active, waiting, stopped] = await Promise.all([
    rpcCall(rpc, 'tellActive', [], 10000).catch(() => []),
    rpcCall(rpc, 'tellWaiting', [0, limit], 10000).catch(() => []),
    rpcCall(rpc, 'tellStopped', [0, limit], 10000).catch(() => []),
  ]);
  const seen = new Set();
  const tasks = [];
  for (const item of [...(active || []), ...(waiting || []), ...(stopped || [])]) {
    const task = toTask(item);
    if (!task || seen.has(task.gid)) continue;
    seen.add(task.gid);
    tasks.push(task);
  }
  const rank = { active: 0, waiting: 1, paused: 2, error: 3, complete: 4, removed: 5 };
  tasks.sort((a, b) => (rank[a.status] ?? 9) - (rank[b.status] ?? 9));
  return tasks;
}

/* ---------------------------------------------------------------- 工具 */

const TOOL_TIMEOUT = 60_000;

function textOutput(value) {
  return [{ type: 'text', text: value.message }];
}

function normalizeUrl(raw) {
  const text = String(raw || '').trim();
  if (!text) throw new Error('缺少下载链接');
  let url;
  try {
    url = new URL(text);
  } catch {
    throw new Error(`不是合法链接：${text}`);
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error(`只接受 http / https 链接，收到的是 ${url.protocol}`);
  }
  return url.toString();
}

const downloadTool = {
  name: 'rayburst_download',
  description:
    '把链接交给本机 Rayburst（aria2-next）下载，要下载文件优先用它而不是 curl。支持大文件、断点续传；Rayburst 没开着会自动拉起。默认存到 Rayburst 的下载目录，别自己传 dir 除非用户要求。想同步等完成就传 waitSeconds（默认 30，上限 300）；大文件先提交不等待，之后用 rayburst_wait 或 rayburst_status 跟进。连不上时回退：curl -L 加 https://gh-proxy.com/ 前缀。返回 gid、文件名与最终路径。',
  timeoutMs: TOOL_TIMEOUT,
  parameters: {
    type: 'object',
    additionalProperties: false,
    required: ['url'],
    properties: {
      url: { type: 'string', description: '要下载的 http / https 链接' },
      dir: { type: 'string', description: '可选：保存目录，留空用 Rayburst 默认目录' },
      out: { type: 'string', description: '可选：另存文件名（不含目录）' },
      waitSeconds: { type: 'integer', description: '最多等多久（秒），默认 30，上限 300；填 0 表示只提交不等待' },
    },
  },
  output: {
    schema: {
      type: 'object',
      additionalProperties: false,
      required: ['message', 'gid', 'status', 'path'],
      properties: {
        message: { type: 'string' },
        gid: { type: 'string' },
        status: { type: 'string' },
        name: { type: 'string' },
        path: { type: 'string' },
        bytes: { type: 'number' },
        total: { type: 'number' },
      },
    },
    render: (_args, value) => textOutput(value),
  },
  async execute(args) {
    const url = normalizeUrl(args.url);
    const { rpc, started } = await ensureRunning();
    const targetDir = args.dir || config.dir || rpc.confDir || '';
    const options = {
      continue: 'true',
      split: '8',
      'max-connection-per-server': '8',
      'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) dsh-rayburst-dl',
    };
    if (targetDir) options.dir = targetDir;
    if (args.out) options.out = args.out;

    const gid = await rpcCall(rpc, 'addUri', [[url], options], 20000);
    const seconds = Math.max(0, Math.min(300, Number(args.waitSeconds ?? 30)));
    const prefix = started ? '（已自动拉起 Rayburst）' : '';

    if (seconds === 0) {
      return {
        message: `已提交到 Rayburst${prefix}，gid=${gid}。用 rayburst_status 看进度。`,
        gid: String(gid),
        status: 'waiting',
        path: '',
      };
    }

    const final = await waitForGid(rpc, String(gid), seconds);
    return {
      message: `${describeTask(final)}${prefix}`,
      gid: final.gid,
      status: final.status,
      name: final.name,
      path: final.dir && final.name ? path.join(final.dir, final.name) : final.name,
      bytes: final.bytes,
      total: final.total,
    };
  },
};

const statusTool = {
  name: 'rayburst_status',
  description: '查看 Rayburst 的下载任务：不传 gid 返回全部任务列表，传 gid 返回该任务详情。',
  timeoutMs: 30_000,
  parameters: {
    type: 'object',
    additionalProperties: false,
    properties: {
      gid: { type: 'string', description: '可选：只看这一个任务' },
      limit: { type: 'integer', description: '可选：最多返回多少条，默认 20' },
    },
  },
  output: {
    schema: {
      type: 'object',
      additionalProperties: false,
      required: ['message', 'tasks'],
      properties: {
        message: { type: 'string' },
        tasks: {
          type: 'array',
          items: {
            type: 'object',
            additionalProperties: false,
            properties: {
              gid: { type: 'string' },
              name: { type: 'string' },
              status: { type: 'string' },
              bytes: { type: 'number' },
              total: { type: 'number' },
              speed: { type: 'number' },
              dir: { type: 'string' },
              error: { type: 'string' },
            },
          },
        },
      },
    },
    render: (_args, value) => textOutput(value),
  },
  async execute(args) {
    const { rpc } = await ensureRunning();
    if (args.gid) {
      const raw = await rpcCall(rpc, 'tellStatus', [String(args.gid), STATUS_KEYS], 10000);
      const task = toTask(raw);
      return { message: describeTask(task), tasks: [task] };
    }
    const tasks = await listTasks(rpc, Math.max(1, Math.min(100, Number(args.limit ?? 20))));
    if (!tasks.length) return { message: 'Rayburst 里没有任务。', tasks: [] };
    const lines = tasks.map((task) => `· ${describeTask(task)}`).join('\n');
    return { message: `共 ${tasks.length} 个任务：\n${lines}`, tasks };
  },
};

const waitTool = {
  name: 'rayburst_wait',
  description: '等一个 Rayburst 任务结束（完成 / 失败），返回最终状态与文件路径。',
  timeoutMs: 320_000,
  parameters: {
    type: 'object',
    additionalProperties: false,
    required: ['gid'],
    properties: {
      gid: { type: 'string', description: '任务 gid' },
      timeoutSeconds: { type: 'integer', description: '最多等多久（秒），默认 120，上限 300' },
    },
  },
  output: downloadTool.output,
  async execute(args) {
    const { rpc } = await ensureRunning();
    const seconds = Math.max(5, Math.min(300, Number(args.timeoutSeconds ?? 120)));
    const final = await waitForGid(rpc, String(args.gid), seconds);
    return {
      message: describeTask(final),
      gid: final.gid,
      status: final.status,
      name: final.name,
      path: final.dir && final.name ? path.join(final.dir, final.name) : final.name,
      bytes: final.bytes,
      total: final.total,
    };
  },
};

const POLL_MS = 700;

async function waitForGid(rpc, gid, seconds) {
  const deadline = Date.now() + seconds * 1000;
  let last = null;
  while (Date.now() < deadline) {
    try {
      const raw = await rpcCall(rpc, 'tellStatus', [gid, STATUS_KEYS], 8000);
      last = toTask(raw);
      if (last && ['complete', 'error', 'removed'].includes(last.status)) return last;
    } catch (error) {
      if (error.aria2Code === 1) {
        // Rayburst 清掉了历史；给个兜底描述
        return last || { gid, status: 'unknown', bytes: 0, total: 0, speed: 0, name: '', dir: '', error: 'Rayburst 已清理这条任务记录' };
      }
      throw error;
    }
    await sleep(POLL_MS);
  }
  if (last) {
    last.error = last.error || `等待超时（${seconds} 秒），任务仍在 ${last.status}`;
    return last;
  }
  return { gid, status: 'unknown', bytes: 0, total: 0, speed: 0, name: '', dir: '', error: `等待超时（${seconds} 秒）` };
}

/* ------------------------------------------------------- /api 通道（前端） */

function registerApi(ctx) {
  const ws = ctx.webServer ?? ctx.get?.('webServer');
  if (!ws || typeof ws.register !== 'function') {
    debugLog('拿不到 webServer，面板接口没挂上');
    ctx.logger?.warn?.('rayburst-dl: 拿不到 webServer，下载面板接口没挂上（工具照常可用）');
    return;
  }

  const handler = async (req, res) => {
    try {
      if (req.headers['x-raydl-client'] !== 'dsh') {
        res.writeHead(403);
        res.end('forbidden');
        return;
      }
      const url = new URL(req.url || '/raydl/state', 'http://127.0.0.1');
      const action = url.pathname.slice('/raydl/'.length) || 'state';
      debugLog(`route ${req.method} ${url.pathname} -> ${action}`);
      let body = {};
      if (req.method === 'POST') {
        const chunks = [];
        for await (const chunk of req) chunks.push(chunk);
        const text = Buffer.concat(chunks).toString('utf8');
        if (text.trim()) body = JSON.parse(text);
      }
      const value = await handleAction(action, body || {});
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: true, value }));
    } catch (error) {
      debugLog(`route 失败: ${error?.message || error}`);
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: false, error: { code: 'raydl/failed', message: String(error?.message || error) } }));
    }
  };

  try {
    ctx.effect(() => {
      const dispose = ws.register({ kind: 'prefix', path: '/raydl', handler });
      debugLog('webServer 路由注册成功: /raydl');
      return () => {
        dispose();
        debugLog('webServer 路由已卸载: /raydl');
      };
    }, 'rayburst-dl: /raydl route');
  } catch (error) {
    debugLog(`webServer 路由注册失败: ${error?.message || error}`);
    ctx.logger?.warn?.(`rayburst-dl: /raydl 路由注册失败 - ${error?.message || error}`);
    return;
  }
  ctx.logger?.info?.('rayburst-dl: /raydl 路由已挂载');
  debugLog('registerApi 完成');
}

async function handleAction(action, body) {
  if (action === 'state') return statePayload();

  if (action === 'add') {
    const url = normalizeUrl(body.url);
    const { rpc, started } = await ensureRunning();
    const options = {
      continue: 'true',
      split: '8',
      'max-connection-per-server': '8',
      'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) dsh-rayburst-dl',
    };
    const dir = body.dir || config.dir || rpc.confDir || '';
    if (dir) options.dir = dir;
    if (body.out) options.out = String(body.out);
    const gid = await rpcCall(rpc, 'addUri', [[url], options], 20000);
    return { gid: String(gid), started };
  }

  if (action === 'op') {
    const gid = String(body.gid || '');
    const op = String(body.op || '');
    const { rpc } = await ensureRunning();
    if (op === 'pause') await rpcCall(rpc, 'pause', [gid], 10000);
    else if (op === 'resume') await rpcCall(rpc, 'unpause', [gid], 10000);
    else if (op === 'remove') {
      try {
        await rpcCall(rpc, 'remove', [gid], 10000);
      } catch (error) {
        // 已结束的任务不在 active 列表里，要清的是下载结果
        if (error?.aria2Code === 1) await rpcCall(rpc, 'removeDownloadResult', [gid], 10000);
        else throw error;
      }
    }
    else if (op === 'reveal') {
      const raw = await rpcCall(rpc, 'tellStatus', [gid, STATUS_KEYS], 10000);
      const task = toTask(raw);
      const target = task.dir && task.name ? path.join(task.dir, task.name) : '';
      if (target) spawn('explorer.exe', ['/select,', target], { detached: true, stdio: 'ignore' }).unref();
    } else if (op === 'clearStopped') {
      await rpcCall(rpc, 'purgeDownloadResult', [], 15000);
    } else if (op === 'stopAll') {
      await rpcCall(rpc, 'pauseAll', [], 10000);
    } else {
      throw new Error(`不认识的操作：${op}`);
    }
    return { gid, op };
  }

  if (action === 'config') {
    const patch = {};
    if (typeof body.rpcUrl === 'string') patch.rpcUrl = body.rpcUrl.trim();
    if (typeof body.secret === 'string' && body.secret && !body.secret.includes('•')) patch.secret = body.secret.trim();
    if (typeof body.dir === 'string') patch.dir = body.dir.trim();
    if (typeof body.exePath === 'string') patch.exePath = body.exePath.trim();
    if (typeof body.extensions === 'string') patch.extensions = body.extensions;
    if (typeof body.autoStart === 'boolean') patch.autoStart = body.autoStart;
    const saved = saveConfig(patch);
    if (!saved.ok) throw new Error(saved.message);
    return { config: { ...config, secret: config.secret ? '••••••' : '' } };
  }

  throw new Error(`不认识的动作：${action}`);
}

async function statePayload() {
  let rpc = resolveRpc();
  let running = await probePort(rpc.port);
  let tasks = [];
  let version = '';
  if (running) {
    try {
      tasks = await listTasks(rpc, 60);
    } catch {
      tasks = [];
    }
    try {
      const ping = await fetch(`http://127.0.0.1:${rpc.port}/jsonrpc`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 'ping', method: 'aria2.getVersion', params: [rpc.secret ? `token:${rpc.secret}` : ''] .filter(Boolean) }),
        signal: AbortSignal.timeout(4000),
      });
      const body = await ping.json();
      version = body?.result?.version || '';
    } catch {
      version = '';
    }
  }
  return {
    ok: true,
    rayburst: { running, version, port: rpc.port, source: rpc.source, confFile: rpc.confFile || '' },
    config: {
      rpcUrl: config.rpcUrl,
      secret: config.secret ? '••••••' : '',
      hasSecret: Boolean(config.secret),
      dir: config.dir,
      autoStart: config.autoStart,
      exePath: config.exePath,
      extensions: config.extensions,
    },
    tasks,
    defaults: { dir: config.dir || rpc.confDir || '', exe: findExe() || '' },
  };
}


/* ---------------------------------------------------------------- apply */

export function apply(ctx) {
  ctx.tools.register(downloadTool);
  ctx.tools.register(statusTool);
  ctx.tools.register(waitTool);

  probeElectron();

  if (typeof ctx.inject === 'function') {
    ctx.inject(['connection', 'webServer'], (scope) => registerApi(scope));
  } else {
    registerApi(ctx);
  }
}
