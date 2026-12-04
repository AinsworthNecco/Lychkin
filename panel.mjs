import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { spawn, execFileSync } from 'node:child_process';

const PORT = Number(process.env.PORT || 8787);
const HOST = process.env.HOST || '127.0.0.1';
const STATE_DIR = process.env.PHONEHOST_DIR || path.join(os.homedir(), '.phonehost');
const CONFIG_PATH = path.join(STATE_DIR, 'config.json');
const WEBHOOK_PATH = path.join(STATE_DIR, 'webhook');
const TUNNEL_URL_PATH = path.join(STATE_DIR, 'tunnel_url');
const HTML_PATH = new URL('./panel.html', import.meta.url);

fs.mkdirSync(STATE_DIR, { recursive: true });

function defaultRootDir() {
  if (process.env.PHONEHOST_ROOT) return path.resolve(process.env.PHONEHOST_ROOT);
  const termuxDownloads = path.join(os.homedir(), 'storage', 'downloads');
  if (fs.existsSync(termuxDownloads)) return path.join(termuxDownloads, 'Server');
  return path.join(os.homedir(), 'Server');
}

function loadConfig() {
  let saved = {};
  try {
    if (fs.existsSync(CONFIG_PATH)) {
      saved = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
    }
  } catch {}
  let webhookFromFile = '';
  try {
    if (fs.existsSync(WEBHOOK_PATH)) {
      webhookFromFile = fs.readFileSync(WEBHOOK_PATH, 'utf8').trim();
    }
  } catch {}
  const cfg = {
    serverName: saved.serverName || 'PhoneHost',
    rootDir: saved.rootDir || defaultRootDir(),
    startupCmd: saved.startupCmd ?? '',
    webhookUrl: saved.webhookUrl ?? webhookFromFile ?? '',
    password: saved.password ?? (process.env.PANEL_PASS || ''),
  };
  fs.mkdirSync(cfg.rootDir, { recursive: true });
  return cfg;
}

let config = loadConfig();

function saveConfig(next) {
  config = { ...config, ...next };
  fs.mkdirSync(config.rootDir, { recursive: true });
  fs.writeFileSync(CONFIG_PATH, JSON.stringify(config, null, 2));
  if (typeof next.webhookUrl === 'string') {
    fs.writeFileSync(WEBHOOK_PATH, next.webhookUrl.trim());
  }
}

// --- Auth session store (used only when config.password is non-empty) ---
const sessions = new Set();

function parseCookies(req) {
  const raw = req.headers.cookie || '';
  const out = {};
  for (const part of raw.split(';')) {
    const idx = part.indexOf('=');
    if (idx > 0) out[part.slice(0, idx).trim()] = decodeURIComponent(part.slice(idx + 1).trim());
  }
  return out;
}

function isAuthed(req) {
  if (!config.password) return true;
  const cookies = parseCookies(req);
  if (cookies.ph_session && sessions.has(cookies.ph_session)) return true;
  const headerPass = req.headers['x-panel-pass'];
  return typeof headerPass === 'string' && headerPass === config.password;
}

// --- Console ring buffer + SSE ---
const MAX_LOGS = 600;
const logs = [];
let logSeq = 0;
const sseClients = new Set();

let appProc = null;
let appStatus = 'stopped'; // stopped | starting | running
let appStartedAt = null;
let shellProc = null;

function pushLog(stream, text) {
  const lines = String(text).replace(/\r\n/g, '\n').split('\n');
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (i === lines.length - 1 && line === '') continue;
    const entry = { id: ++logSeq, ts: Date.now(), stream, text: line };
    logs.push(entry);
    if (logs.length > MAX_LOGS) logs.shift();
    broadcast('log', entry);
  }
}

function broadcast(event, data) {
  const payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const res of sseClients) {
    try { res.write(payload); } catch { sseClients.delete(res); }
  }
}

function setStatus(status) {
  appStatus = status;
  if (status !== 'running') appStartedAt = null;
  broadcast('status', { status, startedAt: appStartedAt });
}

function killTree(proc) {
  return new Promise((resolve) => {
    if (!proc || proc.exitCode !== null) return resolve();
    let done = false;
    const finish = () => { if (!done) { done = true; resolve(); } };
    proc.once('exit', finish);
    try {
      if (process.platform === 'win32') {
        spawn('taskkill', ['/pid', String(proc.pid), '/T', '/F'], { stdio: 'ignore' });
      } else {
        process.kill(-proc.pid, 'SIGTERM');
        setTimeout(() => {
          if (!done) {
            try { process.kill(-proc.pid, 'SIGKILL'); } catch {}
            finish();
          }
        }, 2500);
      }
    } catch {
      try { proc.kill('SIGKILL'); } catch {}
      finish();
    }
    setTimeout(finish, 3000);
  });
}

function startApp() {
  if (appProc && appProc.exitCode === null) {
    return { ok: false, error: 'Server is already running' };
  }
  const cmd = (config.startupCmd || '').trim();
  if (!cmd) {
    return { ok: false, error: 'Chưa đặt Startup Command. Hãy nhập lệnh chạy (vd: node index.js) rồi bấm Save.' };
  }
  fs.mkdirSync(config.rootDir, { recursive: true });
  setStatus('starting');
  pushLog('system', `$ ${cmd}  (cwd: ${config.rootDir})`);

  const proc = spawn(cmd, {
    cwd: config.rootDir,
    shell: true,
    detached: process.platform !== 'win32',
    env: { ...process.env, FORCE_COLOR: '0', TERM: 'xterm-256color' },
  });
  appProc = proc;
  appStartedAt = Date.now();
  setStatus('running');

  proc.stdout?.on('data', (d) => pushLog('stdout', d.toString('utf8')));
  proc.stderr?.on('data', (d) => pushLog('stderr', d.toString('utf8')));
  proc.on('error', (err) => {
    pushLog('stderr', `[error] ${err.message}`);
  });
  proc.on('exit', (code, signal) => {
    if (appProc === proc) {
      appProc = null;
      setStatus('stopped');
      pushLog('system', `Process exited (code=${code ?? 'null'}, signal=${signal ?? 'none'})`);
    }
  });
  return { ok: true };
}

async function stopApp() {
  if (!appProc) {
    setStatus('stopped');
    return { ok: true };
  }
  pushLog('system', 'Stopping server...');
  const proc = appProc;
  await killTree(proc);
  appProc = null;
  setStatus('stopped');
  return { ok: true };
}

function runShellCommand(command, cwd = config.rootDir) {
  if (shellProc && shellProc.exitCode === null) {
    return { ok: false, error: 'Đang có một lệnh shell khác chạy, hãy đợi xong hoặc bấm Abort.' };
  }
  fs.mkdirSync(cwd, { recursive: true });
  pushLog('shell', `$ ${command}`);
  const proc = spawn(command, {
    cwd,
    shell: true,
    detached: process.platform !== 'win32',
    env: { ...process.env, DEBIAN_FRONTEND: 'noninteractive', FORCE_COLOR: '0' },
  });
  shellProc = proc;
  broadcast('shell_state', { running: true, command });
  proc.stdout?.on('data', (d) => pushLog('shell', d.toString('utf8')));
  proc.stderr?.on('data', (d) => pushLog('stderr', d.toString('utf8')));
  proc.on('error', (err) => pushLog('stderr', `[shell error] ${err.message}`));
  proc.on('exit', (code) => {
    if (shellProc === proc) shellProc = null;
    pushLog('system', `[shell done] exit=${code ?? 'null'}`);
    broadcast('shell_state', { running: false, code });
  });
  return { ok: true };
}

// --- Safe file paths inside rootDir ---
function resolveSafe(rel = '') {
  const cleanRel = String(rel || '').replace(/^[/\\]+/, '');
  const root = path.resolve(config.rootDir);
  const target = path.resolve(root, cleanRel);
  if (target !== root && !target.startsWith(root + path.sep)) {
    const err = new Error('Path outside Server directory');
    err.status = 403;
    throw err;
  }
  return { root, target, rel: path.relative(root, target).replace(/\\/g, '/') };
}

// --- System metrics (Android SELinux safe) ---
let prevCpu = null;
let prevNet = null;
let diskCache = { ts: 0, total: 0, used: 0, free: 0 };

function getMemStats() {
  const total = os.totalmem();
  let free = os.freemem();
  try {
    const meminfo = fs.readFileSync('/proc/meminfo', 'utf8');
    const mTotal = meminfo.match(/MemTotal:\s+(\d+)\s+kB/);
    const mAvail = meminfo.match(/MemAvailable:\s+(\d+)\s+kB/);
    if (mTotal && mAvail) {
      const t = Number(mTotal[1]) * 1024;
      const a = Number(mAvail[1]) * 1024;
      return { total: t, used: Math.max(0, t - a), free: a };
    }
  } catch {}
  return { total, used: Math.max(0, total - free), free };
}

function getCpuPercent() {
  try {
    const stat = fs.readFileSync('/proc/stat', 'utf8').split('\n')[0];
    const nums = stat.trim().split(/\s+/).slice(1).map(Number);
    if (nums.length >= 4) {
      const idle = nums[3] + (nums[4] || 0);
      const total = nums.reduce((a, b) => a + b, 0);
      if (prevCpu) {
        const dTotal = total - prevCpu.total;
        const dIdle = idle - prevCpu.idle;
        prevCpu = { total, idle };
        if (dTotal > 0) return Math.round(((dTotal - dIdle) / dTotal) * 1000) / 10;
      }
      prevCpu = { total, idle };
    }
  } catch {}
  // Fallback when /proc/stat is blocked by Android SELinux
  const cpus = os.cpus()?.length || 1;
  const load = os.loadavg()[0] || 0;
  return Math.min(100, Math.round((load / cpus) * 1000) / 10);
}

function getNetStats() {
  try {
    const lines = fs.readFileSync('/proc/net/dev', 'utf8').split('\n').slice(2);
    let rx = 0;
    let tx = 0;
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('lo:')) continue;
      const parts = trimmed.split(/[:\s]+/);
      if (parts.length >= 10) {
        rx += Number(parts[1]) || 0;
        tx += Number(parts[9]) || 0;
      }
    }
    const now = Date.now();
    if (prevNet) {
      const dt = (now - prevNet.ts) / 1000;
      if (dt > 0.2) {
        const rxBps = Math.max(0, Math.round((rx - prevNet.rx) / dt));
        const txBps = Math.max(0, Math.round((tx - prevNet.tx) / dt));
        prevNet = { ts: now, rx, tx };
        return { available: true, rxBps, txBps, totalRx: rx, totalTx: tx };
      }
    }
    prevNet = { ts: now, rx, tx };
    return { available: true, rxBps: 0, txBps: 0, totalRx: rx, totalTx: tx };
  } catch {
    return { available: false, rxBps: null, txBps: null };
  }
}

function getDiskStats() {
  const now = Date.now();
  if (now - diskCache.ts < 8000) return diskCache;
  try {
    if (process.platform !== 'win32') {
      const out = execFileSync('df', ['-k', config.rootDir], { encoding: 'utf8', timeout: 1500 });
      const lines = out.trim().split('\n');
      const cols = lines[lines.length - 1].trim().split(/\s+/);
      if (cols.length >= 4) {
        diskCache = {
          ts: now,
          total: Number(cols[1]) * 1024,
          used: Number(cols[2]) * 1024,
          free: Number(cols[3]) * 1024,
        };
        return diskCache;
      }
    } else if (typeof fs.statfsSync === 'function') {
      const st = fs.statfsSync(config.rootDir);
      const total = st.blocks * st.bsize;
      const free = st.bfree * st.bsize;
      diskCache = { ts: now, total, used: total - free, free };
      return diskCache;
    }
  } catch {}
  return diskCache;
}

function getTunnelUrl() {
  try {
    if (fs.existsSync(TUNNEL_URL_PATH)) {
      return fs.readFileSync(TUNNEL_URL_PATH, 'utf8').trim();
    }
  } catch {}
  return '';
}

function checkCmd(cmd, args = ['--version']) {
  try {
    const out = execFileSync(cmd, args, { encoding: 'utf8', timeout: 1500, stdio: ['ignore', 'pipe', 'pipe'] });
    return { installed: true, version: out.trim().split('\n')[0].slice(0, 60) };
  } catch {
    return { installed: false, version: '' };
  }
}

// --- HTTP helpers ---
function readBody(req, maxBytes = 10 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > maxBytes) {
        reject(Object.assign(new Error('Payload too large'), { status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

async function readJson(req) {
  const buf = await readBody(req);
  if (!buf.length) return {};
  return JSON.parse(buf.toString('utf8'));
}

function sendJson(res, status, data) {
  const body = JSON.stringify(data);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(body);
}

const isSdcardPath = (p) => /^\/(sdcard|storage\/emulated|data\/media)/.test(p) || p.includes('/storage/downloads');

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
    const p = url.pathname;

    if (req.method === 'GET' && p === '/api/auth/state') {
      return sendJson(res, 200, { required: Boolean(config.password), authed: isAuthed(req) });
    }

    if (req.method === 'POST' && p === '/api/auth/login') {
      const body = await readJson(req);
      if (!config.password || body.password === config.password) {
        const sid = crypto.randomBytes(24).toString('hex');
        sessions.add(sid);
        res.setHeader('Set-Cookie', `ph_session=${sid}; Path=/; HttpOnly; SameSite=Lax`);
        return sendJson(res, 200, { ok: true });
      }
      return sendJson(res, 401, { ok: false, error: 'Sai mật khẩu' });
    }

    if (req.method === 'GET' && p === '/') {
      const html = fs.readFileSync(HTML_PATH, 'utf8');
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      return res.end(html);
    }

    if (!isAuthed(req)) {
      return sendJson(res, 401, { error: 'Unauthorized' });
    }

    if (req.method === 'GET' && p === '/api/stats') {
      return sendJson(res, 200, {
        serverName: config.serverName,
        status: appStatus,
        appStartedAt,
        uptimeSec: Math.floor(os.uptime()),
        platform: process.platform,
        arch: process.arch,
        cpus: os.cpus()?.length || 1,
        cpuPercent: getCpuPercent(),
        mem: getMemStats(),
        disk: getDiskStats(),
        net: getNetStats(),
        rootDir: config.rootDir,
        startupCmd: config.startupCmd,
        tunnelUrl: getTunnelUrl(),
        shellRunning: Boolean(shellProc && shellProc.exitCode === null),
      });
    }

    if (req.method === 'GET' && p === '/api/console/stream') {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive',
      });
      res.write(`event: init\ndata: ${JSON.stringify({ status: appStatus, startedAt: appStartedAt, logs })}\n\n`);
      sseClients.add(res);
      req.on('close', () => sseClients.delete(res));
      return;
    }

    if (req.method === 'POST' && p === '/api/app/action') {
      const { action } = await readJson(req);
      if (action === 'start') return sendJson(res, 200, startApp());
      if (action === 'stop') return sendJson(res, 200, await stopApp());
      if (action === 'restart') {
        await stopApp();
        return sendJson(res, 200, startApp());
      }
      return sendJson(res, 400, { ok: false, error: 'Unknown action' });
    }

    if (req.method === 'POST' && p === '/api/app/stdin') {
      const { input } = await readJson(req);
      if (!appProc || appProc.exitCode !== null || !appProc.stdin?.writable) {
        return sendJson(res, 400, { ok: false, error: 'Server is not running' });
      }
      pushLog('stdin', `> ${input}`);
      appProc.stdin.write(String(input) + '\n');
      return sendJson(res, 200, { ok: true });
    }

    if (req.method === 'POST' && p === '/api/shell/run') {
      const { command } = await readJson(req);
      if (!command || !String(command).trim()) return sendJson(res, 400, { ok: false, error: 'Empty command' });
      return sendJson(res, 200, runShellCommand(String(command).trim()));
    }

    if (req.method === 'POST' && p === '/api/shell/kill') {
      if (shellProc) {
        await killTree(shellProc);
        shellProc = null;
        pushLog('system', '[shell aborted]');
        broadcast('shell_state', { running: false, code: null });
      }
      return sendJson(res, 200, { ok: true });
    }

    // --- File Manager APIs ---
    if (req.method === 'GET' && p === '/api/files/list') {
      const { target, rel } = resolveSafe(url.searchParams.get('path') || '');
      const entries = fs.readdirSync(target, { withFileTypes: true }).map((ent) => {
        const full = path.join(target, ent.name);
        let stat = { size: 0, mtimeMs: 0 };
        try { stat = fs.statSync(full); } catch {}
        return {
          name: ent.name,
          isDir: ent.isDirectory(),
          size: ent.isDirectory() ? 0 : stat.size,
          mtimeMs: stat.mtimeMs,
        };
      });
      entries.sort((a, b) => (a.isDir !== b.isDir ? (a.isDir ? -1 : 1) : a.name.localeCompare(b.name)));
      return sendJson(res, 200, { path: rel, rootDir: config.rootDir, entries });
    }

    if (req.method === 'GET' && p === '/api/files/read') {
      const { target, rel } = resolveSafe(url.searchParams.get('path') || '');
      const st = fs.statSync(target);
      if (st.isDirectory()) return sendJson(res, 400, { error: 'Cannot read directory' });
      if (st.size > 2 * 1024 * 1024) return sendJson(res, 400, { error: 'File quá lớn (>2MB), hãy dùng Download.' });
      const buf = fs.readFileSync(target);
      if (buf.includes(0)) return sendJson(res, 400, { error: 'File nhị phân không thể mở trong editor.' });
      return sendJson(res, 200, { path: rel, content: buf.toString('utf8') });
    }

    if (req.method === 'POST' && p === '/api/files/write') {
      const { path: relPath, content } = await readJson(req);
      const { target } = resolveSafe(relPath);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, String(content ?? ''), 'utf8');
      return sendJson(res, 200, { ok: true });
    }

    if (req.method === 'POST' && p === '/api/files/mkdir') {
      const { path: relPath } = await readJson(req);
      const { target } = resolveSafe(relPath);
      fs.mkdirSync(target, { recursive: true });
      return sendJson(res, 200, { ok: true });
    }

    if (req.method === 'POST' && p === '/api/files/rename') {
      const { oldPath, newPath } = await readJson(req);
      const a = resolveSafe(oldPath);
      const b = resolveSafe(newPath);
      fs.renameSync(a.target, b.target);
      return sendJson(res, 200, { ok: true });
    }

    if (req.method === 'POST' && p === '/api/files/delete') {
      const { path: relPath } = await readJson(req);
      if (!relPath) return sendJson(res, 400, { error: 'Cannot delete root directory' });
      const { target } = resolveSafe(relPath);
      fs.rmSync(target, { recursive: true, force: true });
      return sendJson(res, 200, { ok: true });
    }

    if (req.method === 'GET' && p === '/api/files/download') {
      const { target } = resolveSafe(url.searchParams.get('path') || '');
      const st = fs.statSync(target);
      if (st.isDirectory()) return sendJson(res, 400, { error: 'Cannot download directory' });
      res.writeHead(200, {
        'Content-Type': 'application/octet-stream',
        'Content-Disposition': `attachment; filename="${encodeURIComponent(path.basename(target))}"`,
        'Content-Length': st.size,
      });
      return fs.createReadStream(target).pipe(res);
    }

    if (req.method === 'POST' && p === '/api/files/upload') {
      const dirRel = url.searchParams.get('path') || '';
      const fileName = path.basename(url.searchParams.get('name') || 'upload.bin');
      const { target } = resolveSafe(path.posix.join(dirRel.replace(/\\/g, '/'), fileName));
      const buf = await readBody(req, 50 * 1024 * 1024);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, buf);
      return sendJson(res, 200, { ok: true, size: buf.length });
    }

    // --- Packages & Runtimes ---
    if (req.method === 'GET' && p === '/api/packages/status') {
      const tools = {
        node: checkCmd('node', ['-v']),
        npm: checkCmd('npm', ['-v']),
        python: checkCmd('python3', ['--version']),
        pip: checkCmd('pip3', ['--version']),
        git: checkCmd('git', ['--version']),
        ffmpeg: checkCmd('ffmpeg', ['-version']),
        cloudflared: checkCmd('cloudflared', ['--version']),
      };
      if (!tools.python.installed) tools.python = checkCmd('python', ['--version']);
      if (!tools.pip.installed) tools.pip = checkCmd('pip', ['--version']);
      const hasPackageJson = fs.existsSync(path.join(config.rootDir, 'package.json'));
      const hasRequirements = fs.existsSync(path.join(config.rootDir, 'requirements.txt'));
      return sendJson(res, 200, { tools, hasPackageJson, hasRequirements, onSdcard: isSdcardPath(config.rootDir) });
    }

    if (req.method === 'POST' && p === '/api/packages/install') {
      const { kind, pkgName } = await readJson(req);
      const presets = {
        node: 'pkg install -y nodejs-lts',
        python: 'pkg install -y python',
        git: 'pkg install -y git',
        ffmpeg: 'pkg install -y ffmpeg',
        tmux: 'pkg install -y tmux',
        'npm-install': isSdcardPath(config.rootDir) ? 'npm install --no-bin-links' : 'npm install',
        'pip-install': 'pip install -r requirements.txt',
      };
      let cmd = presets[kind];
      if (!cmd && ['pkg', 'npm', 'pip'].includes(kind)) {
        const clean = String(pkgName || '').trim();
        if (!/^[a-zA-Z0-9@._/:=<>+-]+$/.test(clean)) {
          return sendJson(res, 400, { ok: false, error: 'Tên gói không hợp lệ' });
        }
        if (kind === 'pkg') cmd = `pkg install -y ${clean}`;
        if (kind === 'npm') cmd = isSdcardPath(config.rootDir) ? `npm install --no-bin-links ${clean}` : `npm install ${clean}`;
        if (kind === 'pip') cmd = `pip install ${clean}`;
      }
      if (!cmd) return sendJson(res, 400, { ok: false, error: 'Invalid install request' });
      return sendJson(res, 200, runShellCommand(cmd));
    }

    // --- Settings & Webhook ---
    if (req.method === 'GET' && p === '/api/settings') {
      return sendJson(res, 200, {
        serverName: config.serverName,
        rootDir: config.rootDir,
        startupCmd: config.startupCmd,
        webhookUrl: config.webhookUrl,
        hasPassword: Boolean(config.password),
      });
    }

    if (req.method === 'POST' && p === '/api/settings') {
      const body = await readJson(req);
      const next = {};
      if (typeof body.serverName === 'string' && body.serverName.trim()) next.serverName = body.serverName.trim().slice(0, 40);
      if (typeof body.startupCmd === 'string') next.startupCmd = body.startupCmd.trim();
      if (typeof body.rootDir === 'string' && body.rootDir.trim()) next.rootDir = path.resolve(body.rootDir.trim());
      if (typeof body.webhookUrl === 'string') next.webhookUrl = body.webhookUrl.trim();
      if (typeof body.password === 'string') next.password = body.password;
      saveConfig(next);
      return sendJson(res, 200, { ok: true, config: { ...next, password: undefined, hasPassword: Boolean(config.password) } });
    }

    if (req.method === 'POST' && p === '/api/webhook/test') {
      if (!config.webhookUrl) return sendJson(res, 400, { ok: false, error: 'Chưa cấu hình Discord Webhook URL' });
      const resp = await fetch(config.webhookUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          embeds: [{
            title: `${config.serverName} — Webhook Test`,
            description: `Tunnel: ${getTunnelUrl() || 'local'}\nFolder: \`${config.rootDir}\``,
            color: 0x22c55e,
            timestamp: new Date().toISOString(),
          }],
        }),
      });
      if (!resp.ok) return sendJson(res, 502, { ok: false, error: `Discord trả HTTP ${resp.status}` });
      return sendJson(res, 200, { ok: true });
    }

    sendJson(res, 404, { error: 'Not found' });
  } catch (err) {
    sendJson(res, err.status || 500, { error: err.message || 'Internal error' });
  }
});

server.listen(PORT, HOST, () => {
  pushLog('system', `PhoneHost Panel listening on http://${HOST}:${PORT}`);
  pushLog('system', `Default workspace: ${config.rootDir}`);
});
