'use strict';
// language: JavaScript, file: server.js, runtime: Node.js 18+, deps: express, express-session, multer, bcryptjs
// 极简网盘：登录 / 新建文件夹 / 上传 / 分享下载。密码 bcrypt 散列，会话走签名 Cookie，前端零 JS。

const express = require('express');
const session = require('express-session');
const multer = require('multer');
const bcrypt = require('bcryptjs');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const ROOT = __dirname;
const DATA_DIR = path.join(ROOT, 'data');
const STORE_DIR = path.join(ROOT, 'storage');
const USERS_FILE = path.join(DATA_DIR, 'users.json');
const FILES_FILE = path.join(DATA_DIR, 'files.json');
const PORT = Number(process.env.PORT || 3800);

// 账号密码：首次启动时写进 data/users.json（存 bcrypt 散列，不存明文）
const ACCOUNT = { username: '123456', password: '123456' };
const MAX_SIZE = 512 * 1024 * 1024; // 单文件上限 512MB

const state = { users: [], files: [] };

/* ---------- 存取 ---------- */

function readJson(file, def) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return def;
  }
}

function writeJson(file, obj) {
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2));
  fs.renameSync(tmp, file);
}

const persistUsers = () => writeJson(USERS_FILE, state.users);
const persistFiles = () => writeJson(FILES_FILE, state.files);

function boot() {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.mkdirSync(STORE_DIR, { recursive: true });
  state.users = readJson(USERS_FILE, []);
  state.files = readJson(FILES_FILE, []);
  if (!state.users.some((u) => u.username === ACCOUNT.username)) {
    state.users.push({
      id: crypto.randomUUID(),
      username: ACCOUNT.username,
      passHash: bcrypt.hashSync(ACCOUNT.password, 10),
      createdAt: new Date().toISOString(),
    });
    persistUsers();
  }
}
boot();

/* ---------- 工具 ---------- */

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

// multer/busboy 按 latin1 解出原始字节，这里还原成 UTF-8 文件名
function fixName(name) {
  const dec = Buffer.from(String(name || 'unnamed'), 'latin1').toString('utf8');
  return dec.includes('\uFFFD') ? String(name || 'unnamed') : dec;
}

const byId = (id) => state.files.find((f) => f.id === id) || null;
const childrenOf = (uid, pid) =>
  state.files
    .filter((f) => f.userId === uid && (f.parentId || '') === (pid || ''))
    .sort((a, b) => (a.type === b.type ? a.name.localeCompare(b.name, 'zh') : a.type === 'folder' ? -1 : 1));

// 从根到当前文件夹的路径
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

// 某节点下的全部后代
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

/* ---------- 模板 ---------- */

const CSS = `
:root{--bg:#0e1116;--panel:#161b23;--line:#242c37;--txt:#e6e9ee;--dim:#8b96a5;--acc:#4c8dff}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--txt);font:15px/1.6 -apple-system,"Segoe UI","Microsoft YaHei",sans-serif}
a{color:var(--acc);text-decoration:none}
a:hover{text-decoration:underline}
.wrap{max-width:900px;margin:0 auto;padding:28px 18px 60px}
.top{display:flex;align-items:center;gap:14px;margin-bottom:22px}
.top h1{font-size:19px;margin:0;font-weight:600;letter-spacing:.5px}
.top .sp{flex:1}
.dim{color:var(--dim);font-size:13px}
.card{background:var(--panel);border:1px solid var(--line);border-radius:10px;padding:20px}
.row{display:flex;gap:10px;flex-wrap:wrap;margin-bottom:12px}
input[type=text],input[type=password],input[type=file]{background:#0f141b;border:1px solid var(--line);color:var(--txt);
  border-radius:8px;padding:9px 12px;font-size:14px;outline:none;flex:1;min-width:180px}
input:focus{border-color:var(--acc)}
button{background:var(--acc);color:#fff;border:0;border-radius:8px;padding:9px 16px;font-size:14px;cursor:pointer}
button.ghost{background:#222a35}
button.danger{background:#3a2028;color:#ff8690}
table{width:100%;border-collapse:collapse}
th,td{text-align:left;padding:10px 8px;border-bottom:1px solid var(--line);font-size:14px;vertical-align:middle}
th{color:var(--dim);font-weight:500;font-size:12px;letter-spacing:.6px;text-transform:uppercase}
td.a{text-align:right;white-space:nowrap}
td.a form{display:inline}
td.a button{padding:5px 10px;font-size:12px}
.crumb{margin-bottom:14px;font-size:14px}
.banner{background:#132033;border:1px solid #1f3a5f;border-radius:10px;padding:12px 14px;margin-bottom:16px;font-size:14px}
.banner input{width:100%;margin-top:6px;background:#0b1220;border:1px solid #1f3a5f;color:#cfe2ff;border-radius:7px;padding:8px 10px}
.err{color:#ff8690}
.empty{color:var(--dim);padding:26px 0;text-align:center;font-size:14px}
.tree{list-style:none;padding-left:0;margin:0}
.tree ul{list-style:none;padding-left:22px;margin:6px 0;border-left:1px dashed var(--line)}
.tree li{padding:6px 0}
.wrap.h{min-height:100vh;display:flex;flex-direction:column;align-items:center;justify-content:center;padding:24px}
.loginbox{width:100%;max-width:380px}
.loginbox h1{font-size:20px;margin:0 0 20px;text-align:center;font-weight:600;letter-spacing:4px}
.loginbox .card{padding:26px 24px}
.loginbox .row{margin-bottom:14px}
.loginbox .row:last-child{margin-bottom:0}
.loginbox .row button{width:100%}
.head{display:flex;align-items:center;gap:12px;flex-wrap:wrap;margin-bottom:14px}
.head .crumb{margin:0;flex:1;min-width:140px}
.head .acts{display:flex;gap:8px;flex:none}
.head .acts button{padding:7px 15px;font-size:13px;border-radius:8px}
.mask{position:fixed;inset:0;background:rgba(0,0,0,.62);display:none;align-items:center;justify-content:center;z-index:60;padding:18px}
.mask.on{display:flex}
.dialog{width:100%;max-width:440px;background:var(--panel);border:1px solid var(--line);border-radius:14px;padding:22px}
.dialog h2{font-size:16px;margin:0 0 16px;font-weight:600}
.dialog .foot{display:flex;gap:10px;justify-content:flex-end;margin-top:18px}
.dialog .foot button{padding:8px 18px}
.dialog input[type=text]{width:100%}
#drop{border:1.5px dashed #2e3846;border-radius:10px;padding:34px 18px;text-align:center;color:var(--dim);cursor:pointer;transition:.15s;font-size:14px}
#drop.hot{border-color:var(--acc);background:#152238;color:var(--txt)}
#drop b{color:var(--acc);font-weight:600}
.flist{margin-top:12px;max-height:170px;overflow:auto;font-size:13px}
.flist div{display:flex;justify-content:space-between;gap:12px;padding:7px 2px;border-bottom:1px solid var(--line)}
.flist span:last-child{color:var(--dim);flex:none}
.prog{height:4px;background:var(--line);border-radius:2px;margin-top:14px;overflow:hidden;display:none}
.prog.on{display:block}
.prog i{display:block;height:100%;width:0;background:var(--acc);transition:width .18s}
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
<p class="dim" style="margin:14px 0 0">修改前必须验证当前密码；密码以 bcrypt 散列存储，不保存明文。</p>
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
  var prog    = document.getElementById('prog');
  var bar     = prog.querySelector('i');
  var hint    = document.getElementById('progress-text');
  var parent  = document.getElementById('cur-p').value;
  var queue   = [];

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

  function render(){
    list.innerHTML = '';
    queue.forEach(function(f, idx){
      var row = document.createElement('div');
      var a = document.createElement('span');
      var b = document.createElement('span');
      a.textContent = f.name;
      b.textContent = fmt(f.size) + '  ✕';
      b.style.cursor = 'pointer';
      b.addEventListener('click', function(){ queue.splice(idx, 1); render(); });
      row.appendChild(a); row.appendChild(b);
      list.appendChild(row);
    });
    goBtn.disabled = queue.length === 0;
    goBtn.textContent = queue.length ? '上传 ' + queue.length + ' 个文件' : '上传';
  }

  function addFiles(files){
    Array.prototype.forEach.call(files, function(f){ queue.push(f); });
    render();
  }

  drop.addEventListener('click', function(){ picker.click(); });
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

  goBtn.addEventListener('click', function(){
    if (!queue.length) return;
    var fd = new FormData();
    fd.append('p', parent);
    queue.forEach(function(f){ fd.append('files', f, f.name); });

    goBtn.disabled = true;
    prog.classList.add('on');
    hint.textContent = '上传中 0%';

    var xhr = new XMLHttpRequest();
    xhr.open('POST', '/upload');
    xhr.upload.addEventListener('progress', function(e){
      if (!e.lengthComputable) return;
      var pct = Math.round(e.loaded / e.total * 100);
      bar.style.width = pct + '%';
      hint.textContent = '上传中 ' + pct + '%';
    });
    xhr.addEventListener('load', function(){
      if (xhr.status >= 200 && xhr.status < 400) {
        bar.style.width = '100%';
        hint.textContent = '完成，正在刷新…';
        location.href = '/drive' + (parent ? '?p=' + encodeURIComponent(parent) : '');
      } else {
        hint.textContent = '上传失败（' + xhr.status + '）';
        goBtn.disabled = false;
      }
    });
    xhr.addEventListener('error', function(){
      hint.textContent = '网络错误，上传失败';
      goBtn.disabled = false;
    });
    xhr.send(fd);
  });
})();
`;

/* ---------- 应用 ---------- */

const app = express();
app.disable('x-powered-by');
app.use(express.urlencoded({ extended: false }));
app.use(
  session({
    name: 'netdisk.sid',
    secret: process.env.SESSION_SECRET || crypto.randomBytes(32).toString('hex'),
    resave: false,
    saveUninitialized: false,
    cookie: { httpOnly: true, sameSite: 'lax', maxAge: 7 * 24 * 3600 * 1000 },
  })
);

const upload = multer({
  storage: multer.diskStorage({
    destination: (req, file, cb) => cb(null, STORE_DIR),
    filename: (req, file, cb) => cb(null, crypto.randomUUID()),
  }),
  limits: { fileSize: MAX_SIZE },
});

function requireAuth(req, res, next) {
  if (req.session && req.session.uid) return next();
  return res.redirect('/login');
}

const baseUrl = (req) => `${req.protocol}://${req.get('host')}`;

/* 登录 */

app.get('/', (req, res) => res.redirect(req.session && req.session.uid ? '/drive' : '/login'));

app.get('/login', (req, res) => {
  if (req.session && req.session.uid) return res.redirect('/drive');
  res.type('html').send(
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

app.post('/login', (req, res) => {
  const username = String((req.body && req.body.username) || '').trim();
  const password = String((req.body && req.body.password) || '');
  const user = state.users.find((u) => u.username === username);
  if (!user || !bcrypt.compareSync(password, user.passHash)) {
    return res.status(401).type('html').send(
      page(
        '登录失败',
        `<div class="loginbox">
<h1>极简网盘</h1>
<div class="card"><p class="err">账号或密码错误</p><p><a href="/login">返回重试</a></p></div>
</div>`,
        'h'
      )
    );
  }
  req.session.uid = user.id;
  req.session.uname = user.username;
  res.redirect('/drive');
});

app.get('/logout', (req, res) => req.session.destroy(() => res.redirect('/login')));

/* 账号设置：登录后改账号 / 改密码 */

const currentUser = (req) => state.users.find((u) => u.id === req.session.uid) || null;

app.get('/account', requireAuth, (req, res) => {
  const user = currentUser(req);
  if (!user) return res.redirect('/logout');
  res.type('html').send(page('账号设置', accountPage(user, '')));
});

app.post('/account', requireAuth, (req, res) => {
  const user = currentUser(req);
  if (!user) return res.redirect('/logout');

  const body = req.body || {};
  const curPass = String(body.current || '');
  const newName = String(body.username || '').trim();
  const pass1 = String(body.password || '');
  const pass2 = String(body.password2 || '');
  const fail = (msg) => res.status(400).type('html').send(page('账号设置', accountPage(user, msg)));

  if (!bcrypt.compareSync(curPass, user.passHash)) return fail('当前密码不正确');
  if (!newName) return fail('账号不能为空');
  if (newName.length > 40) return fail('账号最多 40 个字符');
  if (state.users.some((u) => u.id !== user.id && u.username === newName)) return fail('这个账号名已被占用');
  if (pass1 || pass2) {
    if (pass1.length < 4) return fail('新密码至少 4 位');
    if (pass1 !== pass2) return fail('两次输入的新密码不一致');
  }

  user.username = newName;
  if (pass1) user.passHash = bcrypt.hashSync(pass1, 10);
  user.updatedAt = new Date().toISOString();
  persistUsers();

  req.session.uname = user.username;
  res.redirect('/drive?ok=account');
});

/* 主目录 */

app.get('/drive', requireAuth, (req, res) => {
  const uid = req.session.uid;
  const p = String(req.query.p || '');
  const share = String(req.query.share || '');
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
    `<a href="/drive">全部文件</a>` +
    crumbs.map((c) => ` / <a href="/drive?p=${c.id}">${esc(c.name)}</a>`).join('');

  const banner = share
    ? `<div class="banner">分享链接（任何人凭链接可下载）
<input type="text" readonly value="${esc(baseUrl(req))}/s/${esc(share)}" onclick="this.select()"></div>`
    : '';

  const notice =
    req.query.ok === 'account'
      ? `<div class="banner">账号设置已保存（账号或密码已更新）</div>`
      : '';

  res.type('html').send(
    page(
      '我的网盘',
      `<div class="top"><h1>我的网盘</h1><span class="dim">${esc(req.session.uname)}</span><span class="sp"></span>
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
<div class="prog" id="prog"><i></i></div>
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

app.post('/folder', requireAuth, (req, res) => {
  const uid = req.session.uid;
  const p = String((req.body && req.body.p) || '');
  const name = String((req.body && req.body.name) || '').trim().slice(0, 120);
  if (name) {
    state.files.push({
      id: crypto.randomUUID(),
      userId: uid,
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
  res.redirect(`/drive${p ? `?p=${p}` : ''}`);
});

/* 上传 */

app.post('/upload', requireAuth, upload.array('files', 20), (req, res) => {
  const uid = req.session.uid;
  const p = String((req.body && req.body.p) || '');
  for (const file of req.files || []) {
    state.files.push({
      id: crypto.randomUUID(),
      userId: uid,
      parentId: p || null,
      name: fixName(file.originalname),
      type: 'file',
      size: file.size,
      storedName: path.basename(file.path),
      shareToken: null,
      createdAt: new Date().toISOString(),
    });
  }
  if (req.files && req.files.length) persistFiles();
  res.redirect(`/drive${p ? `?p=${p}` : ''}`);
});

/* 分享 */

app.post('/share', requireAuth, (req, res) => {
  const uid = req.session.uid;
  const p = String((req.body && req.body.p) || '');
  const item = byId(String((req.body && req.body.id) || ''));
  if (item && item.userId === uid) {
    if (!item.shareToken) {
      item.shareToken = crypto.randomBytes(12).toString('hex');
      persistFiles();
    }
    return res.redirect(`/drive?${p ? `p=${p}&` : ''}share=${item.shareToken}`);
  }
  res.redirect('/drive');
});

/* 删除 */

app.post('/delete', requireAuth, (req, res) => {
  const uid = req.session.uid;
  const p = String((req.body && req.body.p) || '');
  const item = byId(String((req.body && req.body.id) || ''));
  if (item && item.userId === uid) {
    const doomed = [item, ...descendants(uid, item.id)];
    const ids = new Set(doomed.map((f) => f.id));
    for (const f of doomed) {
      if (f.storedName) fs.promises.unlink(path.join(STORE_DIR, f.storedName)).catch(() => {});
    }
    state.files = state.files.filter((f) => !ids.has(f.id));
    persistFiles();
  }
  res.redirect(`/drive${p ? `?p=${p}` : ''}`);
});

/* 登录用户下载 */

app.get('/dl/:id', requireAuth, (req, res) => {
  const item = byId(req.params.id);
  if (!item || item.userId !== req.session.uid || item.type !== 'file') return res.status(404).send('文件不存在');
  const abs = path.join(STORE_DIR, item.storedName);
  if (!fs.existsSync(abs)) return res.status(410).send('文件已被清理');
  res.download(abs, item.name);
});

/* 公开分享 */

function sharedRoot(token) {
  return state.files.find((f) => f.shareToken === token) || null;
}

app.get('/s/:token', (req, res) => {
  const root = sharedRoot(req.params.token);
  if (!root) return res.status(404).type('html').send(page('链接失效', `<div class="card"><p class="err">分享链接不存在或已失效</p></div>`));
  const owner = state.users.find((u) => u.id === root.userId);
  const token = root.shareToken;

  if (root.type === 'file') {
    return res.type('html').send(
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

  const tree = childrenOf(root.userId, root.id);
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

  res.type('html').send(
    page(
      '分享文件夹',
      `<div class="top"><h1>分享文件夹</h1></div>
<div class="card">
<p style="font-size:16px">📁 ${esc(root.name)}</p>
<p class="dim">${tree.length} 项 · 分享者 ${esc(owner ? owner.username : '未知')}</p>
<div style="margin-top:14px">${renderTree(root.id, 0)}</div>
</div>`
    )
  );
});

app.get('/s/:token/f/:id', (req, res) => {
  const root = sharedRoot(req.params.token);
  if (!root) return res.status(404).send('链接失效');
  const item = byId(req.params.id);
  if (!item || item.type !== 'file') return res.status(404).send('文件不存在');
  const inside = item.id === root.id || descendants(root.userId, root.id).some((f) => f.id === item.id);
  if (item.userId !== root.userId || !inside) return res.status(403).send('无权访问');
  const abs = path.join(STORE_DIR, item.storedName);
  if (!fs.existsSync(abs)) return res.status(410).send('文件已被清理');
  res.download(abs, item.name);
});

/* 错误兜底 */

app.use((err, req, res, next) => {
  if (err && err.code === 'LIMIT_FILE_SIZE') {
    return res.status(413).type('html').send(page('上传失败', `<div class="card"><p class="err">文件超过 ${fmtSize(MAX_SIZE)} 上限</p><p><a href="/drive">返回</a></p></div>`));
  }
  console.error('[error]', err && err.message);
  res.status(500).send('服务器错误');
});

app.listen(PORT, () => {
  console.log(`网盘已启动: http://127.0.0.1:${PORT}  账号: ${ACCOUNT.username}`);
});
