'use strict';
// language: JavaScript, file: server.js, runtime: Node.js 18+
// 零依赖网盘：登录 / 新建文件夹 / 上传 / 分享下载 / 改账号密码。
// 只用 Node 内置模块：node:http、node:crypto、node:fs。没有 npm install，没有 node_modules。

const http = require('node:http');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');

const ROOT = __dirname;
const DATA_DIR = path.join(ROOT, 'data');
const STORE_DIR = path.join(ROOT, 'storage');
const USERS_FILE = path.join(DATA_DIR, 'users.json');
const FILES_FILE = path.join(DATA_DIR, 'files.json');
const PORT = Number(process.env.PORT || 3800);

// 首次启动写进 data/users.json，只存 scrypt 散列，不存明文
const ACCOUNT = { username: '123456', password: '123456' };
const MAX_SIZE = Number(process.env.MAX_SIZE || 512 * 1024 * 1024); // 单文件上限
const MAX_FILES = 20; // 单次上传文件数
const FORM_LIMIT = 256 * 1024; // 普通表单体积上限
const SESSION_TTL = 7 * 24 * 3600 * 1000;

const state = { users: [], files: [] };

/* ---------- 存取 ---------- */

function readJson(file, def) {
  let raw;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch {
    return def; // 文件不存在：用默认值
  }
  try {
    return JSON.parse(raw.replace(/^\uFEFF/, '')); // 容忍记事本之类加的 BOM
  } catch (e) {
    // 文件在但内容坏了：不静默清空，直接报错停下，避免把用户数据当空库重建
    throw new Error(`数据文件损坏，无法解析：${file}\n${e.message}`);
  }
}

function writeJson(file, obj) {
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2));
  fs.renameSync(tmp, file);
}

const persistUsers = () => writeJson(USERS_FILE, state.users);
const persistFiles = () => writeJson(FILES_FILE, state.files);

/* ---------- 密码（scrypt，Node 内置） ---------- */

function hashPassword(plain) {
  const salt = crypto.randomBytes(16);
  const key = crypto.scryptSync(String(plain), salt, 64);
  return `scrypt$${salt.toString('hex')}$${key.toString('hex')}`;
}

function verifyPassword(plain, stored) {
  const parts = String(stored || '').split('$');
  if (parts.length !== 3 || parts[0] !== 'scrypt') return false;
  const expect = Buffer.from(parts[2], 'hex');
  const key = crypto.scryptSync(String(plain), Buffer.from(parts[1], 'hex'), expect.length);
  return key.length === expect.length && crypto.timingSafeEqual(key, expect);
}

function boot() {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.mkdirSync(STORE_DIR, { recursive: true });
  state.users = readJson(USERS_FILE, []);
  state.files = readJson(FILES_FILE, []);

  // 老版本用 bcrypt 存的散列这里校验不了：重设为默认密码并提示
  let migrated = 0;
  for (const u of state.users) {
    if (!String(u.passHash || '').startsWith('scrypt$')) {
      u.passHash = hashPassword(ACCOUNT.password);
      u.updatedAt = new Date().toISOString();
      migrated += 1;
    }
  }

  if (!state.users.some((u) => u.username === ACCOUNT.username)) {
    state.users.push({
      id: crypto.randomUUID(),
      username: ACCOUNT.username,
      passHash: hashPassword(ACCOUNT.password),
      createdAt: new Date().toISOString(),
    });
  }
  // 启动后统一落一次盘，保证文件和内存一致（含迁移与新建账号）
  persistUsers();
  if (migrated) {
    console.log(`[注意] ${migrated} 个账号的旧 bcrypt 散列无法校验，已重置为默认密码，请登录后用「账号设置」改成自己的`);
  }
}
boot();

/* ---------- 会话（内存 + HMAC 签名 Cookie） ---------- */

const SESSION_SECRET = process.env.SESSION_SECRET
  ? Buffer.from(process.env.SESSION_SECRET)
  : crypto.randomBytes(32);
const sessions = new Map();

const sign = (sid) => crypto.createHmac('sha256', SESSION_SECRET).update(sid).digest('base64url');

function parseCookies(header) {
  const out = {};
  if (!header) return out;
  for (const pair of String(header).split(';')) {
    const i = pair.indexOf('=');
    if (i < 0) continue;
    out[pair.slice(0, i).trim()] = decodeURIComponent(pair.slice(i + 1).trim());
  }
  return out;
}

function loadSession(req) {
  const raw = parseCookies(req.headers.cookie)['nd'];
  if (!raw) return null;
  const dot = raw.lastIndexOf('.');
  if (dot <= 0) return null;
  const sid = raw.slice(0, dot);
  const mac = raw.slice(dot + 1);
  const expect = sign(sid);
  if (mac.length !== expect.length) return null;
  if (!crypto.timingSafeEqual(Buffer.from(mac), Buffer.from(expect))) return null;
  const s = sessions.get(sid);
  if (!s) return null;
  if (s.exp < Date.now()) {
    sessions.delete(sid);
    return null;
  }
  s.exp = Date.now() + SESSION_TTL;
  return { sid, data: s };
}

function createSession(res, data) {
  const sid = crypto.randomBytes(24).toString('base64url');
  sessions.set(sid, { ...data, exp: Date.now() + SESSION_TTL });
  res.setHeader('Set-Cookie', `nd=${sid}.${sign(sid)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${Math.floor(SESSION_TTL / 1000)}`);
  return sid;
}

function dropSession(req, res, session) {
  if (session) sessions.delete(session.sid);
  res.setHeader('Set-Cookie', 'nd=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0');
}

// 定时清理过期会话
setInterval(() => {
  const now = Date.now();
  for (const [sid, s] of sessions) if (s.exp < now) sessions.delete(sid);
}, 60_000).unref();

/* ---------- 通用工具 ---------- */

const esc = (s) =>
  String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

function fmtSize(n) {
  if (n == null) return '-';
  const u = ['B', 'KB', 'MB', 'GB'];
  let i = 0;
  let v = Number(n);
  while (v >= 1024 && i < u.length - 1) {
    v /= 1024;
    i += 1;
  }
  return `${v.toFixed(i === 0 ? 0 : 1)} ${u[i]}`;
}

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

// 放在 nginx 后面时，分享链接要跟着反代给出的协议和域名走
const baseUrl = (req) => {
  const first = (v) => String(v || '').split(',')[0].trim();
  const proto = first(req.headers['x-forwarded-proto']) || 'http';
  const host = first(req.headers['x-forwarded-host']) || first(req.headers.host) || '127.0.0.1';
  return `${proto}://${host}`;
};

/* ---------- HTTP 输出 ---------- */

function sendHtml(res, html, status = 200) {
  if (res.writableEnded) return;
  const body = Buffer.from(html, 'utf8');
  res.writeHead(status, {
    'Content-Type': 'text/html; charset=utf-8',
    'Content-Length': body.length,
    'X-Content-Type-Options': 'nosniff',
  });
  res.end(body);
}

function sendText(res, text, status = 200) {
  if (res.writableEnded) return;
  const body = Buffer.from(String(text), 'utf8');
  res.writeHead(status, { 'Content-Type': 'text/plain; charset=utf-8', 'Content-Length': body.length });
  res.end(body);
}

function redirect(res, location, status = 302) {
  if (res.writableEnded) return;
  res.writeHead(status, { Location: location, 'Content-Length': 0 });
  res.end();
}

function sendFile(res, absPath, name) {
  const stat = fs.statSync(absPath);
  const ascii = String(name).replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_');
  res.writeHead(200, {
    'Content-Type': 'application/octet-stream',
    'Content-Length': stat.size,
    'Content-Disposition': `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(name)}`,
    'X-Content-Type-Options': 'nosniff',
  });
  fs.createReadStream(absPath).pipe(res);
}

async function readBody(req, limit) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) throw new HttpError(413, '请求体过大');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

async function readForm(req) {
  const buf = await readBody(req, FORM_LIMIT);
  const out = {};
  for (const [k, v] of new URLSearchParams(buf.toString('utf8'))) out[k] = v;
  return out;
}

/* ---------- multipart/form-data 解析（流式，文件直接落盘） ---------- */

const CRLFCRLF = Buffer.from('\r\n\r\n');

class ByteReader {
  constructor(stream) {
    this.it = stream[Symbol.asyncIterator]();
    this.buf = Buffer.alloc(0);
    this.eof = false;
  }

  async pull() {
    if (this.eof) return false;
    const r = await this.it.next();
    if (r.done) {
      this.eof = true;
      return false;
    }
    this.buf = this.buf.length ? Buffer.concat([this.buf, r.value]) : r.value;
    return true;
  }

  async take(n) {
    while (this.buf.length < n) if (!(await this.pull())) return null;
    const out = this.buf.subarray(0, n);
    this.buf = this.buf.subarray(n);
    return out;
  }

  // 读到 marker 之前，marker 本身被吃掉
  async until(marker) {
    for (;;) {
      const i = this.buf.indexOf(marker);
      if (i !== -1) {
        const out = this.buf.subarray(0, i);
        this.buf = this.buf.subarray(i + marker.length);
        return out;
      }
      if (!(await this.pull())) return null;
    }
  }

  // 同 until，但边读边交给 write（大文件不占内存）
  async streamUntil(marker, write) {
    const keep = marker.length + 2;
    for (;;) {
      const i = this.buf.indexOf(marker);
      if (i !== -1) {
        if (i > 0) await write(this.buf.subarray(0, i));
        this.buf = this.buf.subarray(i + marker.length);
        return true;
      }
      if (this.eof) break;
      if (this.buf.length > keep) {
        const n = this.buf.length - keep;
        const chunk = this.buf.subarray(0, n);
        this.buf = this.buf.subarray(n);
        await write(chunk);
      }
      if (!(await this.pull())) break;
    }
    const j = this.buf.indexOf(marker);
    if (j !== -1) {
      if (j > 0) await write(this.buf.subarray(0, j));
      this.buf = this.buf.subarray(j + marker.length);
      return true;
    }
    if (this.buf.length) {
      await write(this.buf);
      this.buf = Buffer.alloc(0);
    }
    return false;
  }
}

function dispositionParams(text) {
  const out = {};
  for (const seg of String(text).split(';').slice(1)) {
    const i = seg.indexOf('=');
    if (i < 0) continue;
    const key = seg.slice(0, i).trim().toLowerCase();
    let val = seg.slice(i + 1).trim();
    if (val.startsWith('"')) val = val.slice(1, val.lastIndexOf('"') >= 0 ? val.lastIndexOf('"') : undefined);
    out[key] = val;
  }
  return out;
}

function decodeFilename(params) {
  if (params['filename*']) {
    // RFC 5987: UTF-8''%E4%B8%AD.txt
    const star = params['filename*'];
    const idx = star.indexOf("''");
    try {
      return decodeURIComponent(idx >= 0 ? star.slice(idx + 2) : star);
    } catch {
      return star;
    }
  }
  return params.filename || '';
}

async function parseMultipart(req, destDir) {
  const ctype = String(req.headers['content-type'] || '');
  const m = /boundary=(?:"([^"]+)"|([^;]+))/i.exec(ctype);
  if (!m) throw new HttpError(400, '缺少 multipart boundary');
  const boundary = (m[1] || m[2]).trim();
  const B = Buffer.from('--' + boundary);
  const separator = Buffer.from('\r\n--' + boundary);

  const reader = new ByteReader(req);
  const fields = {};
  const files = [];
  const written = [];
  const streams = [];
  const cleanup = async () => {
    // Windows 下句柄没释放就删不掉，必须等 close 事件
    await Promise.all(
      streams.map(
        (s) =>
          new Promise((done) => {
            if (s.closed || s.destroyed) return done();
            const t = setTimeout(done, 800);
            s.once('close', () => {
              clearTimeout(t);
              done();
            });
            s.destroy();
          })
      )
    );
    for (const f of written) {
      try {
        fs.unlinkSync(f);
      } catch {}
    }
  };

  try {
    if (!(await reader.until(B))) throw new HttpError(400, 'multipart 格式错误');

    for (;;) {
      const dash = await reader.take(2);
      if (!dash) break;
      if (dash[0] === 0x2d && dash[1] === 0x2d) break; // "--" 结束标记
      if (!(dash[0] === 0x0d && dash[1] === 0x0a)) throw new HttpError(400, 'multipart 分隔符异常');

      const headBuf = await reader.until(CRLFCRLF);
      if (!headBuf) throw new HttpError(400, 'multipart 头部截断');
      const head = headBuf.toString('utf8');

      const dispLine = /content-disposition:([^\r\n]*)/i.exec(head);
      const params = dispositionParams(dispLine ? dispLine[1] : '');
      const fieldName = params.name || '';
      const filename = decodeFilename(params);

      if (filename) {
        if (files.length >= MAX_FILES) throw new HttpError(413, `单次最多上传 ${MAX_FILES} 个文件`);
        const stored = crypto.randomUUID();
        const abs = path.join(destDir, stored);
        written.push(abs);

        const out = fs.createWriteStream(abs);
        streams.push(out);
        let size = 0;
        const write = (chunk) => {
          size += chunk.length;
          if (size > MAX_SIZE) throw new HttpError(413, `文件超过 ${fmtSize(MAX_SIZE)} 上限`);
          return new Promise((ok, bad) => {
            if (out.write(chunk)) ok();
            else {
              out.once('drain', ok);
              out.once('error', bad);
            }
          });
        };

        const okEnd = await reader.streamUntil(separator, write);
        await new Promise((ok, bad) => out.end((e) => (e ? bad(e) : ok())));
        if (!okEnd) throw new HttpError(400, 'multipart 上传中断');
        files.push({ field: fieldName, filename, stored, size });
      } else {
        const val = await reader.until(separator);
        if (!val) throw new HttpError(400, 'multipart 字段截断');
        fields[fieldName] = val.toString('utf8');
      }
    }
  } catch (err) {
    await cleanup();
    throw err;
  }

  return { fields, files };
}

/* ---------- 模板 ---------- */

const CSS = `
:root{--bg:#f4f6fa;--panel:#ffffff;--line:#e3e8ef;--txt:#1c2430;--dim:#6b7684;--acc:#2563eb;
  --ghost:#eef1f6;--danger-bg:#fdecec;--danger-fg:#c02b2b;--ring:rgba(37,99,235,.14)}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--txt);font:15px/1.6 -apple-system,"Segoe UI","Microsoft YaHei",sans-serif}
a{color:var(--acc);text-decoration:none}
a:hover{text-decoration:underline}
.wrap{max-width:900px;margin:0 auto;padding:28px 18px 60px}
.top{display:flex;align-items:center;gap:14px;margin-bottom:22px}
.top h1{font-size:19px;margin:0;font-weight:600;letter-spacing:.5px}
.top .sp{flex:1}
.dim{color:var(--dim);font-size:13px}
.card{background:var(--panel);border:1px solid var(--line);border-radius:10px;padding:20px;
  box-shadow:0 1px 2px rgba(16,24,40,.04)}
.row{display:flex;gap:10px;flex-wrap:wrap;margin-bottom:12px}
input[type=text],input[type=password],input[type=file]{background:#fff;border:1px solid var(--line);color:var(--txt);
  border-radius:8px;padding:9px 12px;font-size:14px;outline:none;flex:1;min-width:180px}
input::placeholder{color:#a3adba}
input:focus{border-color:var(--acc);box-shadow:0 0 0 3px var(--ring)}
button{background:var(--acc);color:#fff;border:0;border-radius:8px;padding:9px 16px;font-size:14px;cursor:pointer}
button:hover{filter:brightness(1.06)}
button:disabled{opacity:.5;cursor:not-allowed;filter:none}
button.ghost{background:var(--ghost);color:var(--txt)}
button.danger{background:var(--danger-bg);color:var(--danger-fg)}
table{width:100%;border-collapse:collapse}
th,td{text-align:left;padding:10px 8px;border-bottom:1px solid var(--line);font-size:14px;vertical-align:middle}
th{color:var(--dim);font-weight:500;font-size:12px;letter-spacing:.6px;text-transform:uppercase}
td.a{text-align:right;white-space:nowrap}
td.a form{display:inline}
td.a button{padding:5px 10px;font-size:12px}
tbody tr:hover{background:#fafbfd}
.crumb{margin-bottom:14px;font-size:14px}
.banner{background:#eff5ff;border:1px solid #cfe0ff;border-radius:10px;padding:12px 14px;margin-bottom:16px;font-size:14px;color:#1e3a8a}
.banner input{width:100%;margin-top:6px;background:#fff;border:1px solid #cfe0ff;color:#1e3a8a;border-radius:7px;padding:8px 10px}
.err{color:var(--danger-fg)}
.empty{color:var(--dim);padding:26px 0;text-align:center;font-size:14px}
.tree{list-style:none;padding-left:0;margin:0}
.tree ul{list-style:none;padding-left:22px;margin:6px 0;border-left:1px dashed var(--line)}
.tree li{padding:6px 0}
.wrap.h{min-height:100vh;display:flex;flex-direction:column;align-items:center;justify-content:center;padding:24px}
.loginbox{width:100%;max-width:380px}
.loginbox h1{font-size:20px;margin:0 0 20px;text-align:center;font-weight:600;letter-spacing:4px}
.loginbox .card{padding:26px 24px;box-shadow:0 6px 24px rgba(16,24,40,.07)}
.loginbox .row{margin-bottom:14px}
.loginbox .row:last-child{margin-bottom:0}
.loginbox .row button{width:100%}
.head{display:flex;align-items:center;gap:12px;flex-wrap:wrap;margin-bottom:14px}
.head .crumb{margin:0;flex:1;min-width:140px}
.head .acts{display:flex;gap:8px;flex:none}
.head .acts button{padding:7px 15px;font-size:13px;border-radius:8px}
.mask{position:fixed;inset:0;background:rgba(17,24,39,.38);display:none;align-items:center;justify-content:center;z-index:60;padding:18px}
.mask.on{display:flex}
.dialog{width:100%;max-width:440px;background:var(--panel);border:1px solid var(--line);border-radius:14px;padding:22px;
  box-shadow:0 18px 48px rgba(16,24,40,.18)}
.dialog h2{font-size:16px;margin:0 0 16px;font-weight:600}
.dialog .foot{display:flex;gap:10px;justify-content:flex-end;margin-top:18px}
.dialog .foot button{padding:8px 18px}
.dialog input[type=text]{width:100%}
#drop{border:1.5px dashed #d3dae4;background:#fbfcfe;border-radius:10px;padding:34px 18px;text-align:center;
  color:var(--dim);cursor:pointer;transition:.15s;font-size:14px}
#drop.hot{border-color:var(--acc);background:#eff5ff;color:var(--txt)}
#drop b{color:var(--acc);font-weight:600}
.flist{margin-top:12px;max-height:190px;overflow:auto;font-size:13px}
.frow{position:relative;display:flex;align-items:center;gap:10px;padding:9px 10px;border-bottom:1px solid var(--line);overflow:hidden}
.frow .fill{position:absolute;left:0;top:0;bottom:0;width:0;background:#e6efff;transition:width .2s;z-index:0}
.frow>*:not(.fill){position:relative;z-index:1}
.frow .fname{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.frow .fmeta{color:var(--dim);flex:none;font-variant-numeric:tabular-nums}
.frow .fdel{flex:none;color:var(--dim);cursor:pointer;padding:0 2px}
.frow.done .fill{background:#e8f7ee}
.frow.done .fmeta{color:#1f9254}
.frow.fail .fill{background:#fdecec}
.frow.fail .fmeta{color:var(--danger-fg)}
`;

function page(title, body, wrapClass, script) {
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(title)}</title><style>${CSS}</style></head><body><div class="wrap${wrapClass ? ' ' + wrapClass : ''}">${body}</div>${script ? `<script>${script}</script>` : ''}</body></html>`;
}

/* ---------- 账号设置页 ---------- */

function accountPage(user, message) {
  return `<div class="top"><h1>账号设置</h1><span class="dim">${esc(user.username)}</span><span class="sp"></span>
<a class="dim" href="/drive">返回网盘</a></div>
<div class="card" style="max-width:480px">
${message ? `<p class="err">${esc(message)}</p>` : ''}
<form method="post" action="/account">
<div class="row"><input type="password" name="current" placeholder="当前密码" required autofocus></div>
<div class="row"><input type="text" name="username" value="${esc(user.username)}" placeholder="账号" required maxlength="40" autocomplete="username"></div>
<div class="row"><input type="password" name="password" placeholder="新密码（留空则不修改）" autocomplete="new-password"></div>
<div class="row"><input type="password" name="password2" placeholder="确认新密码" autocomplete="new-password"></div>
<div class="row" style="margin-bottom:0"><button type="submit">保存</button></div>
</form>
<p class="dim" style="margin:14px 0 0">修改前必须验证当前密码；密码以 scrypt 散列存储，不保存明文。</p>
</div>`;
}

/* ---------- 前端脚本（仅主目录页） ---------- */

const DRIVE_JS = `
(function(){
  var mFolder = document.getElementById('m-folder');
  var mUpload = document.getElementById('m-upload');
  var drop    = document.getElementById('drop');
  var picker  = document.getElementById('picker');
  var list    = document.getElementById('flist');
  var goBtn   = document.getElementById('do-upload');
  var hint    = document.getElementById('progress-text');
  var parent  = document.getElementById('cur-p').value;
  var queue   = [];   // { file, pct, state: idle|waiting|uploading|done|fail, el }
  var busy    = false;

  function open(m){ m.classList.add('on'); }
  function closeAll(){ mFolder.classList.remove('on'); mUpload.classList.remove('on'); }

  document.getElementById('btn-folder').addEventListener('click', function(){
    open(mFolder);
    document.getElementById('folder-name').focus();
  });
  document.getElementById('btn-upload').addEventListener('click', function(){
    open(mUpload);
  });
  Array.prototype.forEach.call(document.querySelectorAll('[data-close]'), function(el){
    el.addEventListener('click', closeAll);
  });
  Array.prototype.forEach.call(document.querySelectorAll('.mask'), function(m){
    m.addEventListener('mousedown', function(e){ if (e.target === m) closeAll(); });
  });
  document.addEventListener('keydown', function(e){ if (e.key === 'Escape') closeAll(); });

  function fmt(n){
    if (n == null) return '-';
    var u = ['B','KB','MB','GB'], i = 0, v = n;
    while (v >= 1024 && i < u.length - 1) { v /= 1024; i++; }
    return (i === 0 ? v.toFixed(0) : v.toFixed(1)) + ' ' + u[i];
  }

  function metaText(it){
    if (it.state === 'uploading' || it.state === 'waiting') return Math.round((it.pct || 0) * 100) + '%';
    if (it.state === 'done') return '完成';
    if (it.state === 'fail') return '失败';
    return fmt(it.file.size);
  }

  function paint(it){
    if (!it.el) return;
    it.el.fill.style.width = Math.round((it.pct || 0) * 100) + '%';
    it.el.meta.textContent = metaText(it);
    var cls = 'frow';
    if (it.state === 'done') cls += ' done';
    if (it.state === 'fail') cls += ' fail';
    it.el.row.className = cls;
  }

  function render(){
    list.innerHTML = '';
    queue.forEach(function(it, idx){
      var row  = document.createElement('div');
      var fill = document.createElement('i');
      var name = document.createElement('span');
      var meta = document.createElement('span');
      var del  = document.createElement('span');

      row.className = 'frow';
      fill.className = 'fill';
      name.className = 'fname';
      meta.className = 'fmeta';
      del.className  = 'fdel';

      name.textContent = it.file.name;
      meta.textContent = metaText(it);
      del.textContent  = '✕';
      fill.style.width = Math.round((it.pct || 0) * 100) + '%';
      if (busy) del.style.visibility = 'hidden';
      else del.addEventListener('click', function(){ queue.splice(idx, 1); render(); });

      row.appendChild(fill); row.appendChild(name); row.appendChild(meta); row.appendChild(del);
      list.appendChild(row);
      it.el = { row: row, fill: fill, meta: meta };
      paint(it);
    });
    goBtn.disabled = busy || queue.length === 0;
    if (!busy) goBtn.textContent = queue.length ? '上传 ' + queue.length + ' 个文件' : '上传';
  }

  function addFiles(files){
    if (busy) return;
    Array.prototype.forEach.call(files, function(f){
      queue.push({ file: f, pct: 0, state: 'idle', el: null });
    });
    render();
  }

  drop.addEventListener('click', function(){ if (!busy) picker.click(); });
  picker.addEventListener('change', function(){
    addFiles(picker.files);
    picker.value = '';
  });
  ['dragenter','dragover'].forEach(function(ev){
    drop.addEventListener(ev, function(e){ e.preventDefault(); drop.classList.add('hot'); });
  });
  ['dragleave','drop'].forEach(function(ev){
    drop.addEventListener(ev, function(e){ e.preventDefault(); drop.classList.remove('hot'); });
  });
  drop.addEventListener('drop', function(e){
    if (e.dataTransfer && e.dataTransfer.files) addFiles(e.dataTransfer.files);
  });
  // 整页拖入也接住，避免浏览器直接打开文件；落在拖拽区内的交给上面那层处理
  window.addEventListener('dragover', function(e){ e.preventDefault(); });
  window.addEventListener('drop', function(e){
    e.preventDefault();
    if (drop.contains(e.target)) return;
    if (mUpload.classList.contains('on') && e.dataTransfer && e.dataTransfer.files.length) {
      addFiles(e.dataTransfer.files);
    }
  });

  document.getElementById('folder-form').addEventListener('submit', function(){
    closeAll();
  });

  // 按体积分批：装得下就一次请求发多个文件，超过单请求上限才拆。
  // 90MB 是为了避开常见 CDN/反代对单请求 100MB 级的硬限制。
  var BATCH_MAX = 90 * 1024 * 1024;

  function reload(){ location.href = '/drive' + (parent ? '?p=' + encodeURIComponent(parent) : ''); }

  goBtn.addEventListener('click', function(){
    if (busy || !queue.length) return;

    var items = queue.slice();
    var batches = [];
    var cur = [];
    var curSize = 0;
    items.forEach(function(it){
      if (cur.length && curSize + it.file.size > BATCH_MAX) { batches.push(cur); cur = []; curSize = 0; }
      cur.push(it);
      curSize += it.file.size;
    });
    if (cur.length) batches.push(cur);

    busy = true;
    items.forEach(function(it){ it.pct = 0; it.state = 'waiting'; paint(it); });
    render();
    hint.textContent = '准备上传 ' + items.length + ' 个文件';

    var bi = 0;

    function markBatch(state){
      batches[bi].forEach(function(it){ it.state = state; paint(it); });
    }

    function step(){
      if (bi >= batches.length) {
        busy = false;
        render();
        var bad = queue.filter(function(it){ return it.state === 'fail'; });
        if (bad.length) {
          hint.textContent = '有 ' + bad.length + ' 个失败';
          setTimeout(reload, 2600);
        } else {
          hint.textContent = '完成，正在刷新…';
          reload();
        }
        return;
      }

      var batch = batches[bi];
      hint.textContent = batches.length > 1
        ? '第 ' + (bi + 1) + '/' + batches.length + ' 批'
        : '上传中 0%';

      // 一个请求里多个文件时浏览器只给整体字节数；
      // 这里按每个文件占请求体的字节区间换算成各自的进度。
      var bounds = [];
      var acc = 0;
      batch.forEach(function(it){
        bounds.push({ it: it, from: acc, to: acc + (it.file.size || 1) });
        acc += (it.file.size || 1);
      });

      batch.forEach(function(it){ it.state = 'uploading'; it.pct = 0; paint(it); });

      var fd = new FormData();
      fd.append('p', parent);
      batch.forEach(function(it){ fd.append('files', it.file, it.file.name); });

      var xhr = new XMLHttpRequest();
      xhr.open('POST', '/upload');

      xhr.upload.addEventListener('progress', function(e){
        if (!e.lengthComputable) return;
        bounds.forEach(function(b){
          var p = (e.loaded - b.from) / (b.to - b.from);
          b.it.pct = Math.max(0, Math.min(1, p));
          paint(b.it);
        });
        var overall = Math.round((e.loaded / e.total) * 100);
        hint.textContent = batches.length > 1
          ? '第 ' + (bi + 1) + '/' + batches.length + ' 批 ' + overall + '%'
          : '上传中 ' + overall + '%';
      });

      xhr.addEventListener('load', function(){
        if (xhr.status >= 200 && xhr.status < 400) {
          batch.forEach(function(it){ it.pct = 1; it.state = 'done'; paint(it); });
          bi += 1;
          return step();
        }
        if (xhr.status === 413) {
          markBatch('fail');
          busy = false;
          render();
          hint.textContent = '上传失败（413）：超过服务器允许的大小，检查 nginx 的 client_max_body_size';
          return;
        }
        if (xhr.status === 401 || xhr.status === 302) {
          markBatch('fail');
          busy = false;
          render();
          hint.textContent = '登录已过期，请重新登录';
          return;
        }
        markBatch('fail');
        bi += 1;
        step();
      });

      xhr.addEventListener('error', function(){
        markBatch('fail');
        bi += 1;
        step();
      });

      xhr.send(fd);
    }

    step();
  });
})();
`;

/* ---------- 数据查询 ---------- */

const byId = (id) => state.files.find((f) => f.id === id) || null;

const childrenOf = (uid, pid) =>
  state.files
    .filter((f) => f.userId === uid && (f.parentId || '') === (pid || ''))
    .sort((a, b) => (a.type === b.type ? a.name.localeCompare(b.name, 'zh') : a.type === 'folder' ? -1 : 1));

function breadcrumb(uid, pid) {
  const chain = [];
  let cur = byId(pid || '');
  const guard = new Set();
  while (cur && cur.userId === uid && !guard.has(cur.id)) {
    guard.add(cur.id);
    chain.unshift(cur);
    cur = byId(cur.parentId || '');
  }
  return chain;
}

function descendants(uid, rootId) {
  const out = [];
  const stack = [rootId];
  while (stack.length) {
    const cur = stack.pop();
    for (const f of state.files) {
      if (f.userId === uid && f.parentId === cur) {
        out.push(f);
        if (f.type === 'folder') stack.push(f.id);
      }
    }
  }
  return out;
}

/* ---------- 路由表 ---------- */

const routes = [];

function route(method, pattern, handler) {
  const keys = [];
  const re = new RegExp(`^${pattern.replace(/:[a-zA-Z]+/g, (tok) => { keys.push(tok.slice(1)); return '([^/]+)'; })}/?$`);
  routes.push({ method, re, keys, handler });
}

const currentUser = (ctx) => (ctx.session ? state.users.find((u) => u.id === ctx.session.data.uid) || null : null);

function requireLogin(ctx) {
  if (!ctx.session) return redirect(ctx.res, '/login');
  return null;
}

/* 登录 */

route('GET', '/', (ctx) => redirect(ctx.res, ctx.session ? '/drive' : '/login'));

route('GET', '/login', (ctx) => {
  if (ctx.session) return redirect(ctx.res, '/drive');
  sendHtml(
    ctx.res,
    page(
      '登录 · 网盘',
      `<div class="loginbox">
<h1>极简网盘</h1>
<div class="card">
<form method="post" action="/login">
<div class="row"><input type="text" name="username" placeholder="账号" required autofocus></div>
<div class="row"><input type="password" name="password" placeholder="密码" required></div>
<div class="row"><button type="submit">登录</button></div>
</form>
</div>
</div>`,
      'h'
    )
  );
});

route('POST', '/login', async (ctx) => {
  const form = await readForm(ctx.req);
  const username = String(form.username || '').trim();
  const password = String(form.password || '');
  const user = state.users.find((u) => u.username === username);
  if (!user || !verifyPassword(password, user.passHash)) {
    return sendHtml(
      ctx.res,
      page(
        '登录失败',
        `<div class="loginbox">
<h1>极简网盘</h1>
<div class="card"><p class="err">账号或密码错误</p><p><a href="/login">返回重试</a></p></div>
</div>`,
        'h'
      ),
      401
    );
  }
  createSession(ctx.res, { uid: user.id, uname: user.username });
  redirect(ctx.res, '/drive');
});

route('GET', '/logout', (ctx) => {
  dropSession(ctx.req, ctx.res, ctx.session);
  redirect(ctx.res, '/login');
});

/* 账号设置 */

route('GET', '/account', (ctx) => {
  const guard = requireLogin(ctx);
  if (guard) return guard;
  const user = currentUser(ctx);
  if (!user) return redirect(ctx.res, '/logout');
  sendHtml(ctx.res, page('账号设置', accountPage(user, '')));
});

route('POST', '/account', async (ctx) => {
  const guard = requireLogin(ctx);
  if (guard) return guard;
  const user = currentUser(ctx);
  if (!user) return redirect(ctx.res, '/logout');

  const form = await readForm(ctx.req);
  const curPass = String(form.current || '');
  const newName = String(form.username || '').trim();
  const pass1 = String(form.password || '');
  const pass2 = String(form.password2 || '');
  const fail = (msg) => sendHtml(ctx.res, page('账号设置', accountPage(user, msg)), 400);

  if (!verifyPassword(curPass, user.passHash)) return fail('当前密码不正确');
  if (!newName) return fail('账号不能为空');
  if (newName.length > 40) return fail('账号最多 40 个字符');
  if (state.users.some((u) => u.id !== user.id && u.username === newName)) return fail('这个账号名已被占用');
  if (pass1 || pass2) {
    if (pass1.length < 4) return fail('新密码至少 4 位');
    if (pass1 !== pass2) return fail('两次输入的新密码不一致');
  }

  user.username = newName;
  if (pass1) user.passHash = hashPassword(pass1);
  user.updatedAt = new Date().toISOString();
  persistUsers();

  ctx.session.data.uname = user.username;
  redirect(ctx.res, '/drive?ok=account');
});

/* 主目录 */

route('GET', '/drive', (ctx) => {
  const guard = requireLogin(ctx);
  if (guard) return guard;
  const uid = ctx.session.data.uid;
  const p = String(ctx.query.get('p') || '');
  const share = String(ctx.query.get('share') || '');
  const items = childrenOf(uid, p);
  const crumbs = breadcrumb(uid, p);

  const rows = items.length
    ? items
        .map((f) => {
          const label =
            f.type === 'folder'
              ? `<a href="/drive?p=${f.id}">📁 ${esc(f.name)}</a>`
              : `<a href="/dl/${f.id}">📄 ${esc(f.name)}</a>`;
          const actions =
            f.type === 'folder'
              ? `<form method="post" action="/share"><input type="hidden" name="id" value="${f.id}"><input type="hidden" name="p" value="${esc(p)}"><button class="ghost">分享</button></form>
                 <form method="post" action="/delete" onsubmit="return confirm('删除该文件夹及其中全部内容？')"><input type="hidden" name="id" value="${f.id}"><input type="hidden" name="p" value="${esc(p)}"><button class="danger">删除</button></form>`
              : `<form method="post" action="/share"><input type="hidden" name="id" value="${f.id}"><input type="hidden" name="p" value="${esc(p)}"><button class="ghost">分享</button></form>
                 <form method="post" action="/delete" onsubmit="return confirm('删除该文件？')"><input type="hidden" name="id" value="${f.id}"><input type="hidden" name="p" value="${esc(p)}"><button class="danger">删除</button></form>`;
          return `<tr><td>${label}</td><td class="dim">${f.type === 'folder' ? '文件夹' : fmtSize(f.size)}</td>
<td class="dim">${esc((f.createdAt || '').slice(0, 16).replace('T', ' '))}</td><td class="a">${actions}</td></tr>`;
        })
        .join('')
    : `<tr><td colspan="4" class="empty">这里还是空的，点下面的按钮建文件夹或传文件</td></tr>`;

  const crumb =
    `<a href="/drive">全部文件</a>` + crumbs.map((c) => ` / <a href="/drive?p=${c.id}">${esc(c.name)}</a>`).join('');

  const banner = share
    ? `<div class="banner">分享链接（任何人凭链接可下载）
<input type="text" readonly value="${esc(baseUrl(ctx.req))}/s/${esc(share)}" onclick="this.select()"></div>`
    : '';

  const notice = ctx.query.get('ok') === 'account' ? `<div class="banner">账号设置已保存（账号或密码已更新）</div>` : '';

  sendHtml(
    ctx.res,
    page(
      '我的网盘',
      `<div class="top"><h1>我的网盘</h1><span class="dim">${esc(ctx.session.data.uname)}</span><span class="sp"></span>
<a class="dim" href="/account">账号设置</a><span class="dim">·</span><a class="dim" href="/logout">退出登录</a></div>
${notice}
${banner}
<input type="hidden" id="cur-p" value="${esc(p)}">
<div class="card">
<div class="head">
<div class="crumb">${crumb}</div>
<div class="acts">
<button type="button" id="btn-folder" class="ghost">新建文件夹</button>
<button type="button" id="btn-upload">上传文件</button>
</div>
</div>
<table><thead><tr><th>名称</th><th>大小</th><th>时间</th><th></th></tr></thead><tbody>${rows}</tbody></table>
</div>

<div class="mask" id="m-folder">
<div class="dialog">
<h2>新建文件夹</h2>
<form id="folder-form" method="post" action="/folder">
<input type="hidden" name="p" value="${esc(p)}">
<input type="text" name="name" id="folder-name" placeholder="文件夹名称" required maxlength="120" autocomplete="off">
<div class="foot">
<button type="button" class="ghost" data-close>取消</button>
<button type="submit">创建</button>
</div>
</form>
</div>
</div>

<div class="mask" id="m-upload">
<div class="dialog">
<h2>上传文件</h2>
<input type="file" id="picker" multiple hidden>
<div id="drop">把文件拖到这里，或 <b>点击选择</b></div>
<div class="flist" id="flist"></div>
<div class="foot">
<span class="dim" id="progress-text" style="margin-right:auto"></span>
<button type="button" class="ghost" data-close>关闭</button>
<button type="button" id="do-upload" disabled>上传</button>
</div>
</div>
</div>`,
      '',
      DRIVE_JS
    )
  );
});

/* 新建文件夹 */

route('POST', '/folder', async (ctx) => {
  const guard = requireLogin(ctx);
  if (guard) return guard;
  const form = await readForm(ctx.req);
  const p = String(form.p || '');
  const name = String(form.name || '').trim().slice(0, 120);
  if (name) {
    state.files.push({
      id: crypto.randomUUID(),
      userId: ctx.session.data.uid,
      parentId: p || null,
      name,
      type: 'folder',
      size: null,
      storedName: null,
      shareToken: null,
      createdAt: new Date().toISOString(),
    });
    persistFiles();
  }
  redirect(ctx.res, `/drive${p ? `?p=${p}` : ''}`);
});

/* 上传 */

route('POST', '/upload', async (ctx) => {
  const guard = requireLogin(ctx);
  if (guard) return guard;
  const { fields, files } = await parseMultipart(ctx.req, STORE_DIR);
  const p = String(fields.p || '');
  const uid = ctx.session.data.uid;

  for (const f of files) {
    state.files.push({
      id: crypto.randomUUID(),
      userId: uid,
      parentId: p || null,
      name: f.filename || 'unnamed',
      type: 'file',
      size: f.size,
      storedName: f.stored,
      shareToken: null,
      createdAt: new Date().toISOString(),
    });
  }
  if (files.length) persistFiles();
  redirect(ctx.res, `/drive${p ? `?p=${p}` : ''}`);
});

/* 分享 */

route('POST', '/share', async (ctx) => {
  const guard = requireLogin(ctx);
  if (guard) return guard;
  const form = await readForm(ctx.req);
  const p = String(form.p || '');
  const item = byId(String(form.id || ''));
  if (item && item.userId === ctx.session.data.uid) {
    if (!item.shareToken) {
      item.shareToken = crypto.randomBytes(12).toString('hex');
      persistFiles();
    }
    return redirect(ctx.res, `/drive?${p ? `p=${p}&` : ''}share=${item.shareToken}`);
  }
  redirect(ctx.res, '/drive');
});

/* 删除 */

route('POST', '/delete', async (ctx) => {
  const guard = requireLogin(ctx);
  if (guard) return guard;
  const form = await readForm(ctx.req);
  const p = String(form.p || '');
  const uid = ctx.session.data.uid;
  const item = byId(String(form.id || ''));
  if (item && item.userId === uid) {
    const doomed = [item, ...descendants(uid, item.id)];
    const ids = new Set(doomed.map((f) => f.id));
    for (const f of doomed) {
      if (f.storedName) fsp.unlink(path.join(STORE_DIR, f.storedName)).catch(() => {});
    }
    state.files = state.files.filter((f) => !ids.has(f.id));
    persistFiles();
  }
  redirect(ctx.res, `/drive${p ? `?p=${p}` : ''}`);
});

/* 登录用户下载 */

route('GET', '/dl/:id', (ctx) => {
  const guard = requireLogin(ctx);
  if (guard) return guard;
  const item = byId(ctx.params.id);
  if (!item || item.userId !== ctx.session.data.uid || item.type !== 'file') return sendText(ctx.res, '文件不存在', 404);
  const abs = path.join(STORE_DIR, item.storedName);
  if (!fs.existsSync(abs)) return sendText(ctx.res, '文件已被清理', 410);
  sendFile(ctx.res, abs, item.name);
});

/* 公开分享 */

const sharedRoot = (token) => state.files.find((f) => f.shareToken === token) || null;

route('GET', '/s/:token', (ctx) => {
  const root = sharedRoot(ctx.params.token);
  if (!root) {
    return sendHtml(ctx.res, page('链接失效', `<div class="card"><p class="err">分享链接不存在或已失效</p></div>`), 404);
  }
  const owner = state.users.find((u) => u.id === root.userId);
  const token = root.shareToken;

  if (root.type === 'file') {
    return sendHtml(
      ctx.res,
      page(
        '分享文件',
        `<div class="top"><h1>分享文件</h1></div>
<div class="card">
<p style="font-size:16px">📄 ${esc(root.name)}</p>
<p class="dim">${fmtSize(root.size)} · 分享者 ${esc(owner ? owner.username : '未知')}</p>
<p><a href="/s/${token}/f/${root.id}"><button type="button">下载</button></a></p>
</div>`
      )
    );
  }

  const total = descendants(root.userId, root.id).length;
  const renderTree = (pid, depth) => {
    const kids = childrenOf(root.userId, pid);
    if (!kids.length) return depth === 0 ? `<div class="empty">空文件夹</div>` : '';
    return `<ul class="tree">${kids
      .map((k) =>
        k.type === 'folder'
          ? `<li>📁 ${esc(k.name)}${renderTree(k.id, depth + 1)}</li>`
          : `<li>📄 <a href="/s/${token}/f/${k.id}">${esc(k.name)}</a> <span class="dim">${fmtSize(k.size)}</span></li>`
      )
      .join('')}</ul>`;
  };

  sendHtml(
    ctx.res,
    page(
      '分享文件夹',
      `<div class="top"><h1>分享文件夹</h1></div>
<div class="card">
<p style="font-size:16px">📁 ${esc(root.name)}</p>
<p class="dim">${total} 项 · 分享者 ${esc(owner ? owner.username : '未知')}</p>
<div style="margin-top:14px">${renderTree(root.id, 0)}</div>
</div>`
    )
  );
});

route('GET', '/s/:token/f/:id', (ctx) => {
  const root = sharedRoot(ctx.params.token);
  if (!root) return sendText(ctx.res, '链接失效', 404);
  const item = byId(ctx.params.id);
  if (!item || item.type !== 'file') return sendText(ctx.res, '文件不存在', 404);
  const inside = item.id === root.id || descendants(root.userId, root.id).some((f) => f.id === item.id);
  if (item.userId !== root.userId || !inside) return sendText(ctx.res, '无权访问', 403);
  const abs = path.join(STORE_DIR, item.storedName);
  if (!fs.existsSync(abs)) return sendText(ctx.res, '文件已被清理', 410);
  sendFile(ctx.res, abs, item.name);
});

/* ---------- 服务 ---------- */

async function dispatch(req, res) {
  const url = new URL(req.url, `http://${req.headers.host || '127.0.0.1'}`);
  let pathname;
  try {
    pathname = decodeURIComponent(url.pathname);
  } catch {
    return sendText(res, '路径不合法', 400);
  }

  const session = loadSession(req);
  const ctx = { req, res, query: url.searchParams, params: {}, session };

  const method = req.method === 'HEAD' ? 'GET' : req.method;
  for (const r of routes) {
    if (r.method !== method) continue;
    const m = r.re.exec(pathname);
    if (!m) continue;
    r.keys.forEach((k, i) => {
      try {
        ctx.params[k] = decodeURIComponent(m[i + 1]);
      } catch {
        ctx.params[k] = m[i + 1];
      }
    });
    return r.handler(ctx);
  }
  sendText(res, '404 Not Found', 404);
}

const server = http.createServer((req, res) => {
  res.setHeader('X-Frame-Options', 'SAMEORIGIN');
  dispatch(req, res).catch((err) => {
    const status = err instanceof HttpError ? err.status : 500;
    if (status >= 500) console.error('[error]', err && err.stack ? err.stack : err);
    if (res.headersSent) return res.destroy();
    if (status === 413) {
      return sendHtml(
        res,
        page('上传失败', `<div class="card"><p class="err">${esc(err.message || '文件过大')}</p><p><a href="/drive">返回</a></p></div>`),
        413
      );
    }
    sendText(res, status === 500 ? '服务器错误' : err.message || '请求错误', status);
  });
});

server.on('clientError', (err, socket) => {
  if (socket.writable) socket.end('HTTP/1.1 400 Bad Request\r\n\r\n');
});

server.listen(PORT, () => {
  console.log(`网盘已启动: http://127.0.0.1:${PORT}  账号: ${ACCOUNT.username}  依赖: 0`);
});
