#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""极简网盘 —— 只用 Python 标准库，无需 pip install，无需 node。

    python3 netdisk.py

只需要 Python 3.7+。默认端口 3800。
环境变量：PORT / MAX_SIZE / SESSION_SECRET
"""

import hashlib
import hmac
import json
import os
import re
import secrets
import shutil
import sys
import threading
import time
import urllib.parse
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

# ---------- 配置 ----------

ROOT = os.path.dirname(os.path.abspath(__file__))
VERSION = '1.11.0'
START_TIME = time.time()
DATA_DIR = os.path.join(ROOT, 'data')
STORE_DIR = os.path.join(ROOT, 'storage')
USERS_FILE = os.path.join(DATA_DIR, 'users.json')
FILES_FILE = os.path.join(DATA_DIR, 'files.json')

PORT = int(os.environ.get('PORT') or 3800)
ACCOUNT = ('123456', '123456')          # 首次启动写入，只存散列
MAX_SIZE = int(os.environ.get('MAX_SIZE') or 2 * 1024 * 1024 * 1024)
MAX_FILES = 20
FORM_LIMIT = 256 * 1024
SESSION_TTL = 7 * 24 * 3600

LOCK = threading.RLock()
USERS = []
FILES = []


class HttpError(Exception):
    def __init__(self, status, message):
        super().__init__(message)
        self.status = status
        self.message = message


# ---------- JSON 存取 ----------

def read_json(path, default):
    if not os.path.exists(path):
        return default
    try:
        with open(path, 'r', encoding='utf-8-sig') as f:
            return json.load(f)
    except Exception as exc:
        raise SystemExit('数据文件损坏，无法解析：%s\n%s' % (path, exc))


def write_json(path, obj):
    tmp = '%s.%d.tmp' % (path, os.getpid())
    with open(tmp, 'w', encoding='utf-8') as f:
        json.dump(obj, f, ensure_ascii=False, indent=2)
    os.replace(tmp, path)


def persist_users():
    write_json(USERS_FILE, USERS)


def persist_files():
    write_json(FILES_FILE, FILES)


# ---------- 密码（scrypt） ----------

def hash_password(plain):
    salt = secrets.token_bytes(16)
    key = hashlib.scrypt(plain.encode('utf-8'), salt=salt, n=16384, r=8, p=1, dklen=64)
    return 'scrypt$%s$%s' % (salt.hex(), key.hex())


def verify_password(plain, stored):
    try:
        algo, salt_hex, key_hex = str(stored).split('$')
        if algo != 'scrypt':
            return False
        want = bytes.fromhex(key_hex)
        got = hashlib.scrypt(plain.encode('utf-8'), salt=bytes.fromhex(salt_hex), n=16384, r=8, p=1, dklen=len(want))
        return hmac.compare_digest(got, want)
    except Exception:
        return False


def boot():
    os.makedirs(DATA_DIR, exist_ok=True)
    os.makedirs(STORE_DIR, exist_ok=True)

    global USERS, FILES
    USERS = read_json(USERS_FILE, [])
    FILES = read_json(FILES_FILE, [])

    migrated = 0
    for u in USERS:
        if not str(u.get('passHash', '')).startswith('scrypt$'):
            u['passHash'] = hash_password(ACCOUNT[1])
            u['updatedAt'] = time.strftime('%Y-%m-%dT%H:%M:%SZ', time.gmtime())
            migrated += 1

    if not any(u.get('username') == ACCOUNT[0] for u in USERS):
        USERS.append({
            'id': secrets.token_hex(16),
            'username': ACCOUNT[0],
            'passHash': hash_password(ACCOUNT[1]),
            'createdAt': time.strftime('%Y-%m-%dT%H:%M:%SZ', time.gmtime()),
        })

    persist_users()
    if migrated:
        print('[注意] %d 个账号的旧散列无法校验，已重置为默认密码，请登录后改掉' % migrated, flush=True)


# ---------- 会话 ----------

SESSION_SECRET = (os.environ.get('SESSION_SECRET') or secrets.token_hex(32)).encode('utf-8')
SESSIONS = {}


def sign(sid):
    return hmac.new(SESSION_SECRET, sid.encode('utf-8'), hashlib.sha256).hexdigest()[:43]


def session_new(data):
    sid = secrets.token_urlsafe(24)
    with LOCK:
        SESSIONS[sid] = dict(data, exp=time.time() + SESSION_TTL)
    return sid, '%s.%s' % (sid, sign(sid))


def session_load(cookie_header):
    if not cookie_header:
        return None
    raw = None
    for part in cookie_header.split(';'):
        if '=' not in part:
            continue
        k, v = part.split('=', 1)
        if k.strip() == 'nd':
            raw = v.strip()
    if not raw or '.' not in raw:
        return None
    sid, mac = raw.rsplit('.', 1)
    if not hmac.compare_digest(mac, sign(sid)):
        return None
    with LOCK:
        s = SESSIONS.get(sid)
        if not s:
            return None
        if s['exp'] < time.time():
            SESSIONS.pop(sid, None)
            return None
        s['exp'] = time.time() + SESSION_TTL
    return {'sid': sid, 'data': s}


def session_drop(sess):
    if sess:
        with LOCK:
            SESSIONS.pop(sess['sid'], None)


# ---------- 小工具 ----------

_ESC = {'&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'}


def esc(v):
    return ''.join(_ESC.get(c, c) for c in str(v))


def fmt_size(n):
    if n is None:
        return '-'
    units = ['B', 'KB', 'MB', 'GB', 'TB']
    v = float(n)
    i = 0
    while v >= 1024 and i < len(units) - 1:
        v /= 1024.0
        i += 1
    return ('%d %s' % (int(v), units[i])) if i == 0 else ('%.1f %s' % (v, units[i]))


def disk_space():
    """存储目录所在分区的空间情况"""
    try:
        u = shutil.disk_usage(STORE_DIR)
        return {'total': u.total, 'used': u.used, 'free': u.free}
    except OSError:
        return None


def user_used_bytes(uid):
    total = 0
    for f in FILES:
        if f.get('userId') == uid and f.get('type') == 'file':
            try:
                total += int(f.get('size') or 0)
            except (TypeError, ValueError):
                pass
    return total


def now_iso():
    return time.strftime('%Y-%m-%dT%H:%M:%SZ', time.gmtime())


def new_id():
    return secrets.token_hex(16)


def base_url(headers):
    def first(v):
        return str(v).split(',')[0].strip() if v else ''
    proto = first(headers.get('X-Forwarded-Proto')) or 'http'
    host = first(headers.get('X-Forwarded-Host')) or first(headers.get('Host')) or '127.0.0.1'
    return '%s://%s' % (proto, host)


# ---------- 数据查询 ----------

def by_id(item_id):
    for f in FILES:
        if f.get('id') == item_id:
            return f
    return None


def children_of(uid, pid):
    pid = pid or ''
    kids = [f for f in FILES if f.get('userId') == uid and (f.get('parentId') or '') == pid]
    kids.sort(key=lambda f: (0 if f.get('type') == 'folder' else 1, f.get('name') or ''))
    return kids


def breadcrumb(uid, pid):
    chain = []
    seen = set()
    cur = by_id(pid or '')
    while cur and cur.get('userId') == uid and cur.get('id') not in seen:
        seen.add(cur.get('id'))
        chain.insert(0, cur)
        cur = by_id(cur.get('parentId') or '')
    return chain


def descendants(uid, root_id):
    out = []
    stack = [root_id]
    while stack:
        cur = stack.pop()
        for f in FILES:
            if f.get('userId') == uid and f.get('parentId') == cur:
                out.append(f)
                if f.get('type') == 'folder':
                    stack.append(f.get('id'))
    return out


# ---------- multipart 流式解析 ----------

class BodyReader:
    """按需从 rfile 读数据，边读边找分隔符，避免整包进内存。"""

    def __init__(self, rfile, length, chunk=1 << 16):
        self._rf = rfile
        self._left = length
        self._buf = bytearray()
        self._chunk = chunk

    def _fill(self):
        if self._left <= 0:
            return False
        data = self._rf.read(min(self._chunk, self._left))
        if not data:
            self._left = 0
            return False
        self._left -= len(data)
        self._buf.extend(data)
        return True

    def read_until(self, marker):
        while True:
            i = self._buf.find(marker)
            if i >= 0:
                out = bytes(self._buf[:i])
                del self._buf[:i + len(marker)]
                return out
            if not self._fill():
                return None

    def take(self, n):
        while len(self._buf) < n:
            if not self._fill():
                return None
        out = bytes(self._buf[:n])
        del self._buf[:n]
        return out

    def stream_until(self, marker, sink):
        keep = len(marker) + 2
        while True:
            i = self._buf.find(marker)
            if i >= 0:
                if i:
                    sink(bytes(self._buf[:i]))
                del self._buf[:i + len(marker)]
                return True
            if self._left > 0 and len(self._buf) > keep:
                n = len(self._buf) - keep
                sink(bytes(self._buf[:n]))
                del self._buf[:n]
            if not self._fill():
                break
        i = self._buf.find(marker)
        if i >= 0:
            if i:
                sink(bytes(self._buf[:i]))
            del self._buf[:i + len(marker)]
            return True
        if self._buf:
            sink(bytes(self._buf))
            self._buf = bytearray()
        return False


def _disp_params(text):
    out = {}
    for seg in str(text).split(';')[1:]:
        if '=' not in seg:
            continue
        k, v = seg.split('=', 1)
        k = k.strip().lower()
        v = v.strip()
        if v.startswith('"'):
            end = v.rfind('"')
            v = v[1:end] if end > 0 else v[1:]
        out[k] = v
    return out


def _decode_filename(params):
    star = params.get('filename*')
    if star:
        idx = star.find("''")
        try:
            return urllib.parse.unquote(star[idx + 2:] if idx >= 0 else star, encoding='utf-8', errors='replace')
        except Exception:
            return star
    return params.get('filename') or ''


def parse_multipart(handler, dest_dir):
    ctype = handler.headers.get('Content-Type') or ''
    m = re.search(r'boundary=(?:"([^"]+)"|([^;]+))', ctype, re.I)
    if not m:
        raise HttpError(400, '缺少 multipart boundary')
    boundary = (m.group(1) or m.group(2)).strip().encode('utf-8')

    length = int(handler.headers.get('Content-Length') or 0)
    if length <= 0:
        raise HttpError(411, '缺少 Content-Length')

    reader = BodyReader(handler.rfile, length)
    dash_b = b'--' + boundary
    sep = b'\r\n--' + boundary

    fields = {}
    files = []
    opened = []

    def cleanup():
        for path in opened:
            try:
                os.unlink(path)
            except OSError:
                pass

    try:
        if reader.read_until(dash_b) is None:
            raise HttpError(400, 'multipart 格式错误')

        while True:
            two = reader.take(2)
            if not two:
                break
            if two == b'--':
                break
            if two != b'\r\n':
                raise HttpError(400, 'multipart 分隔符异常')

            head = reader.read_until(b'\r\n\r\n')
            if head is None:
                raise HttpError(400, 'multipart 头部截断')
            headers_text = head.decode('utf-8', 'replace')

            dm = re.search(r'content-disposition:([^\r\n]*)', headers_text, re.I)
            params = _disp_params(dm.group(1) if dm else '')
            field = params.get('name') or ''
            filename = _decode_filename(params)

            if filename:
                if len(files) >= MAX_FILES:
                    raise HttpError(413, '单次最多上传 %d 个文件' % MAX_FILES)
                stored = new_id()
                abspath = os.path.join(dest_dir, stored)
                opened.append(abspath)
                fh = open(abspath, 'wb')
                state = {'size': 0}

                def sink(chunk, fh=fh, state=state):
                    state['size'] += len(chunk)
                    if state['size'] > MAX_SIZE:
                        raise HttpError(413, '文件超过 %s 上限' % fmt_size(MAX_SIZE))
                    fh.write(chunk)

                try:
                    ok = reader.stream_until(sep, sink)
                finally:
                    fh.close()
                if not ok:
                    raise HttpError(400, 'multipart 上传中断')
                files.append({'field': field, 'filename': filename, 'stored': stored, 'size': state['size']})
            else:
                val = reader.read_until(sep)
                if val is None:
                    raise HttpError(400, 'multipart 字段截断')
                fields[field] = val.decode('utf-8', 'replace')
    except Exception:
        cleanup()
        raise

    return fields, files


# ---------- 模板 ----------

CSS = """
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
.sharebox{width:100%;max-width:560px}
.sharebox .card{padding:40px 28px;min-height:280px;display:flex;flex-direction:column;justify-content:center;
  box-shadow:0 6px 24px rgba(16,24,40,.07)}
.quota{margin:0 0 16px}
.qbar{height:6px;background:var(--ghost);border-radius:99px;overflow:hidden;margin-bottom:7px}
.qbar i{display:block;height:100%;background:var(--acc);border-radius:99px;transition:width .3s}
.qtext{color:var(--dim);font-size:13px}
.qtext b{color:var(--txt);font-weight:600}
.lbl{display:block;color:var(--dim);font-size:12px;margin:0 0 6px}
.linkrow{display:flex;gap:8px;margin:0 0 14px}
.linkrow input{flex:1;min-width:0}
.linkrow button{white-space:nowrap}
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
"""


def page(title, body, wrap_class='', script=''):
    cls = (' ' + wrap_class) if wrap_class else ''
    head = (
        '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">\n'
        '<meta name="viewport" content="width=device-width,initial-scale=1">\n'
        '<title>' + esc(title) + '</title><style>' + CSS + '</style></head>'
        '<body><div class="wrap' + cls + '">'
    )
    tail = ('<script>' + script + '</script>' if script else '') + '</body></html>'
    return head + body + '</div>' + tail


LOGIN_PAGE = (
    '<div class="loginbox">\n'
    '<h1>极简网盘</h1>\n'
    '<div class="card">\n'
    '<form method="post" action="/login">\n'
    '<div class="row"><input type="text" name="username" placeholder="账号" required autofocus></div>\n'
    '<div class="row"><input type="password" name="password" placeholder="密码" required></div>\n'
    '<div class="row"><button type="submit">登录</button></div>\n'
    '</form>\n</div>\n</div>'
)


def login_fail_page():
    return (
        '<div class="loginbox">\n'
        '<h1>极简网盘</h1>\n'
        '<div class="card"><p class="err">账号或密码错误</p><p><a href="/login">返回重试</a></p></div>\n'
        '</div>'
    )


def account_page(user, message=''):
    return (
        '<div class="top"><h1>账号设置</h1><span class="dim">' + esc(user.get('username')) + '</span>'
        '<span class="sp"></span>\n<a class="dim" href="/drive">返回网盘</a></div>\n'
        '<div class="card" style="max-width:480px">\n'
        + ('<p class="err">' + esc(message) + '</p>\n' if message else '') +
        '<form method="post" action="/account">\n'
        '<div class="row"><input type="password" name="current" placeholder="当前密码" required autofocus></div>\n'
        '<div class="row"><input type="text" name="username" value="' + esc(user.get('username')) + '"'
        ' placeholder="账号" required maxlength="40" autocomplete="username"></div>\n'
        '<div class="row"><input type="password" name="password" placeholder="新密码（留空则不修改）" autocomplete="new-password"></div>\n'
        '<div class="row"><input type="password" name="password2" placeholder="确认新密码" autocomplete="new-password"></div>\n'
        '<div class="row" style="margin-bottom:0"><button type="submit">保存</button></div>\n'
        '</form>\n'
        '<p class="dim" style="margin:14px 0 0">修改前必须验证当前密码；密码以 scrypt 散列存储，不保存明文。</p>\n'
        '</div>'
    )


DRIVE_JS = r"""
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

  var mShare = document.getElementById('m-share');
  var shareUrl = document.getElementById('share-url');
  var shareDirect = document.getElementById('share-direct');
  var shareName = document.getElementById('share-name');
  var directWrap = document.getElementById('direct-wrap');

  function copyText(text, btn){
    var label = btn.getAttribute('data-label') || btn.textContent;
    if (!btn.getAttribute('data-label')) btn.setAttribute('data-label', label);
    var done = function(){
      btn.textContent = '已复制';
      setTimeout(function(){ btn.textContent = label; }, 1400);
    };
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(done, function(){
        try { document.execCommand('copy'); } catch (e) {}
        done();
      });
    } else {
      try { document.execCommand('copy'); } catch (e) {}
      done();
    }
  }

  function open(m){ m.classList.add('on'); }
  function closeAll(){
    mFolder.classList.remove('on');
    mUpload.classList.remove('on');
    if (mShare) mShare.classList.remove('on');
  }

  // 分享：点按钮 -> 后端生成/复用 token -> 弹窗显示链接，可复制
  Array.prototype.forEach.call(document.querySelectorAll('.js-share'), function(btn){
    btn.addEventListener('click', function(){
      var id = btn.getAttribute('data-id');
      btn.disabled = true;
      fetch('/share', {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded', 'x-requested-with': 'fetch' },
        body: new URLSearchParams({ id: id, p: parent }).toString()
      })
        .then(function(r){ return r.json(); })
        .then(function(d){
          btn.disabled = false;
          if (!d || !d.url) return;
          if (shareName) shareName.textContent = d.name || '';
          shareUrl.value = d.url;
          if (d.direct) {
            shareDirect.value = d.direct;
            if (directWrap) directWrap.style.display = '';
          } else {
            shareDirect.value = '';
            if (directWrap) directWrap.style.display = 'none';
          }
          open(mShare);
          shareUrl.select();
        })
        .catch(function(){ btn.disabled = false; });
    });
  });

  Array.prototype.forEach.call(document.querySelectorAll('.copy'), function(btn){
    btn.addEventListener('click', function(){
      var input = document.getElementById(btn.getAttribute('data-for'));
      if (!input) return;
      input.select();
      copyText(input.value, btn);
    });
  });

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

  // 每个文件单独一个请求，并发上传：三个文件同时走，进度条同时动。
  var CONCURRENCY = 3;

  function reload(){ location.href = '/drive' + (parent ? '?p=' + encodeURIComponent(parent) : ''); }

  goBtn.addEventListener('click', function(){
    if (busy || !queue.length) return;

    var items = queue.slice();
    busy = true;
    items.forEach(function(it){ it.pct = 0; it.state = 'waiting'; paint(it); });
    render();

    var totalBytes = items.reduce(function(s, it){ return s + (it.file.size || 0); }, 0);
    var idx = 0, active = 0, finished = 0, doneCount = 0, failCount = 0;

    function overall(){
      if (!totalBytes) return 0;
      var loaded = items.reduce(function(s, it){
        if (it.state === 'done') return s + (it.file.size || 0);
        return s + (it.file.size || 0) * (it.pct || 0);
      }, 0);
      return Math.round(loaded / totalBytes * 100);
    }

    function updateHint(){
      var t = '上传中 ' + overall() + '%（' + doneCount + '/' + items.length + ' 个完成';
      if (failCount) t += '，' + failCount + ' 个失败';
      hint.textContent = t + '）';
    }

    function finish(){
      busy = false;
      render();
      if (failCount) {
        hint.textContent = '有 ' + failCount + ' 个失败';
        setTimeout(reload, 2600);
      } else {
        hint.textContent = '完成，正在刷新…';
        reload();
      }
    }

    function uploadOne(it, cb){
      it.state = 'uploading';
      paint(it);
      var fd = new FormData();
      fd.append('p', parent);
      fd.append('files', it.file, it.file.name);

      var xhr = new XMLHttpRequest();
      xhr.open('POST', '/upload');

      // 单文件单请求时浏览器给的就是这个文件的真实字节数，进度是真的
      xhr.upload.addEventListener('progress', function(e){
        if (!e.lengthComputable) return;
        it.pct = Math.max(0, Math.min(1, e.loaded / e.total));
        paint(it);
        updateHint();
      });

      xhr.addEventListener('load', function(){
        if (xhr.status >= 200 && xhr.status < 400) return cb(true);
        if (xhr.status === 413) {
          hint.textContent = '「' + it.file.name + '」超出服务器允许的体积（检查 nginx 的 client_max_body_size）';
          return cb(false);
        }
        if (xhr.status === 401 || xhr.status === 302) {
          hint.textContent = '登录已过期，请重新登录';
          return cb(false);
        }
        return cb(false);
      });

      xhr.addEventListener('error', function(){ cb(false); });
      xhr.send(fd);
    }

    // 保持 CONCURRENCY 条同时在跑，先完成的那条接着拿下一个
    function pump(){
      while (active < CONCURRENCY && idx < items.length) {
        var it = items[idx++];
        active += 1;
        uploadOne(it, function(ok){
          active -= 1;
          finished += 1;
          if (ok) { doneCount += 1; it.pct = 1; it.state = 'done'; paint(it); }
          else { failCount += 1; it.state = 'fail'; paint(it); }
          updateHint();
          if (finished >= items.length) finish();
          else pump();
        });
      }
    }

    updateHint();
    pump();
  });
})();"""


# ---------- 页面组装 ----------

def rows_html(items, p):
    if not items:
        return '<tr><td colspan="4" class="empty">这里还是空的，点下面的按钮建文件夹或传文件</td></tr>'
    out = []
    for f in items:
        name = esc(f.get('name'))
        if f.get('type') == 'folder':
            label = '<a href="/drive?p=%s">📁 %s</a>' % (f.get('id'), name)
            confirm = '删除该文件夹及其中全部内容？'
        else:
            label = '<a href="/dl/%s">📄 %s</a>' % (f.get('id'), name)
            confirm = '删除该文件？'
        actions = (
            '<button type="button" class="ghost js-share" data-id="%s">分享</button>\n'
            '<form method="post" action="/delete" onsubmit="return confirm(\'%s\')">'
            '<input type="hidden" name="id" value="%s"><input type="hidden" name="p" value="%s">'
            '<button class="danger">删除</button></form>'
        ) % (f.get('id'), confirm, f.get('id'), esc(p))
        size = '文件夹' if f.get('type') == 'folder' else fmt_size(f.get('size'))
        when = str(f.get('createdAt') or '')[:16].replace('T', ' ')
        out.append(
            '<tr><td>%s</td><td class="dim">%s</td>\n<td class="dim">%s</td><td class="a">%s</td></tr>'
            % (label, size, esc(when), actions)
        )
    return '\n'.join(out)


def drive_html(handler, sess, p, share_token, ok_flag):
    uid = sess['data']['uid']
    items = children_of(uid, p)
    crumbs = breadcrumb(uid, p)

    crumb = '<a href="/drive">全部文件</a>' + ''.join(
        ' / <a href="/drive?p=%s">%s</a>' % (c.get('id'), esc(c.get('name'))) for c in crumbs
    )

    notice = '<div class="banner">账号设置已保存（账号或密码已更新）</div>' if ok_flag else ''

    # 空间：当前账号已用 + 磁盘剩余
    used_bytes = user_used_bytes(uid)
    dsk = disk_space()
    if dsk:
        pct = 0 if dsk['total'] <= 0 else min(100, int(round(dsk['used'] * 100.0 / dsk['total'])))
        space_html = (
            '<div class="quota">\n'
            '<div class="qbar"><i style="width:%d%%"></i></div>\n'
            '<div class="qtext">我的文件 <b>%s</b>　·　磁盘已用 %d%%（剩余 <b>%s</b> / 总共 %s）</div>\n'
            '</div>\n'
        ) % (pct, fmt_size(used_bytes), pct, fmt_size(dsk['free']), fmt_size(dsk['total']))
    else:
        space_html = '<div class="quota"><div class="qtext">我的文件 <b>%s</b></div></div>\n' % fmt_size(used_bytes)

    body = (
        '<div class="top"><h1>我的网盘</h1><span class="dim">' + esc(sess['data'].get('uname')) + '</span>'
        '<span class="sp"></span>\n'
        '<a class="dim" href="/account">账号设置</a><span class="dim">·</span>'
        '<a class="dim" href="/logout">退出登录</a></div>\n'
        + notice + space_html +
        '<input type="hidden" id="cur-p" value="' + esc(p) + '">\n'
        '<div class="card">\n'
        '<div class="head">\n'
        '<div class="crumb">' + crumb + '</div>\n'
        '<div class="acts">\n'
        '<button type="button" id="btn-folder" class="ghost">新建文件夹</button>\n'
        '<button type="button" id="btn-upload">上传文件</button>\n'
        '</div>\n</div>\n'
        '<table><thead><tr><th>名称</th><th>大小</th><th>时间</th><th></th></tr></thead>'
        '<tbody>' + rows_html(items, p) + '</tbody></table>\n'
        '</div>\n\n'
        '<div class="mask" id="m-folder">\n<div class="dialog">\n<h2>新建文件夹</h2>\n'
        '<form id="folder-form" method="post" action="/folder">\n'
        '<input type="hidden" name="p" value="' + esc(p) + '">\n'
        '<input type="text" name="name" id="folder-name" placeholder="文件夹名称" required maxlength="120" autocomplete="off">\n'
        '<div class="foot">\n<button type="button" class="ghost" data-close>取消</button>\n'
        '<button type="submit">创建</button>\n</div>\n</form>\n</div>\n</div>\n\n'
        '<div class="mask" id="m-upload">\n<div class="dialog">\n<h2>上传文件</h2>\n'
        '<input type="file" id="picker" multiple hidden>\n'
        '<div id="drop">把文件拖到这里，或 <b>点击选择</b></div>\n'
        '<div class="flist" id="flist"></div>\n'
        '<div class="foot">\n'
        '<span class="dim" id="progress-text" style="margin-right:auto"></span>\n'
        '<button type="button" class="ghost" data-close>关闭</button>\n'
        '<button type="button" id="do-upload" disabled>上传</button>\n'
        '</div>\n</div>\n</div>\n\n'
        '<div class="mask" id="m-share">\n<div class="dialog">\n<h2>分享</h2>\n'
        '<p class="dim" id="share-name" style="margin:0 0 14px"></p>\n'
        '<label class="lbl">分享页</label>\n'
        '<div class="linkrow"><input type="text" id="share-url" readonly onclick="this.select()">'
        '<button type="button" class="ghost copy" data-for="share-url">复制</button></div>\n'
        '<div id="direct-wrap">\n<label class="lbl">直链（打开即下载，可直接给下载工具）</label>\n'
        '<div class="linkrow"><input type="text" id="share-direct" readonly onclick="this.select()">'
        '<button type="button" class="ghost copy" data-for="share-direct">复制</button></div>\n</div>\n'
        '<p class="dim" style="margin:12px 0 0">拿到链接的人无需登录即可下载</p>\n'
        '<div class="foot">\n<button type="button" class="ghost" data-close>关闭</button>\n</div>\n</div>\n</div>'
    )
    return page('我的网盘', body, '', DRIVE_JS)


def share_tree_html(uid, pid, token, depth):
    kids = children_of(uid, pid)
    if not kids:
        return '<div class="empty">空文件夹</div>' if depth == 0 else ''
    parts = []
    for k in kids:
        if k.get('type') == 'folder':
            parts.append('<li>📁 %s%s</li>' % (esc(k.get('name')), share_tree_html(uid, k.get('id'), token, depth + 1)))
        else:
            parts.append(
                '<li>📄 <a href="/s/%s/f/%s">%s</a> <span class="dim">%s</span></li>'
                % (token, k.get('id'), esc(k.get('name')), fmt_size(k.get('size')))
            )
    return '<ul class="tree">' + ''.join(parts) + '</ul>'


# ---------- 路由 ----------

ROUTES = [
    ('GET', r'^/$', 'h_root'),
    ('GET', r'^/version/?$', 'h_version'),
    ('GET', r'^/login/?$', 'h_login_get'),
    ('POST', r'^/login/?$', 'h_login_post'),
    ('GET', r'^/logout/?$', 'h_logout'),
    ('GET', r'^/account/?$', 'h_account_get'),
    ('POST', r'^/account/?$', 'h_account_post'),
    ('GET', r'^/drive/?$', 'h_drive'),
    ('POST', r'^/folder/?$', 'h_folder'),
    ('POST', r'^/upload/?$', 'h_upload'),
    ('POST', r'^/share/?$', 'h_share'),
    ('POST', r'^/delete/?$', 'h_delete'),
    ('GET', r'^/dl/([0-9a-fA-F]+)(?:\.[^/]*)?(?:/.*)?$', 'h_download'),
    ('GET', r'^/s/([^/]+)$', 'h_share_page'),
    # 直链后面可以跟 .exe / /文件名 之类，只为让浏览器和下载工具认得出类型，一律忽略
    ('GET', r'^/s/([^/]+)/f/([0-9a-fA-F]+)(?:\.[^/]*)?(?:/.*)?$', 'h_share_download'),
]

COMPILED = [(m, re.compile(rx), name) for m, rx, name in ROUTES]


class Handler(BaseHTTPRequestHandler):
    server_version = 'netdisk'
    sys_version = ''
    protocol_version = 'HTTP/1.1'

    # ---- 基础设施 ----
    def log_message(self, fmt, *args):
        pass

    def _send(self, status, body, ctype, extra=None):
        if isinstance(body, str):
            body = body.encode('utf-8')
        self.send_response(status)
        self.send_header('Content-Type', ctype)
        self.send_header('Content-Length', str(len(body)))
        self.send_header('X-Content-Type-Options', 'nosniff')
        self.send_header('X-Frame-Options', 'SAMEORIGIN')
        # 页面和接口都不进浏览器缓存，否则更新后可能看到旧界面
        if ctype.startswith('text/html') or ctype.startswith('application/json'):
            self.send_header('Cache-Control', 'no-store, must-revalidate')
            self.send_header('Pragma', 'no-cache')
        for k, v in (extra or {}).items():
            self.send_header(k, v)
        self.end_headers()
        if body and self.command != 'HEAD':
            self.wfile.write(body)

    def html(self, body, status=200, extra=None):
        self._send(status, body, 'text/html; charset=utf-8', extra)

    def json(self, obj, status=200):
        self._send(status, json.dumps(obj, ensure_ascii=False), 'application/json; charset=utf-8')

    def text(self, body, status=200):
        self._send(status, body, 'text/plain; charset=utf-8')

    def redirect(self, location, status=302, extra=None):
        extra = dict(extra or {})
        extra['Location'] = location
        self._send(status, b'', 'text/plain; charset=utf-8', extra)

    def cookie_header(self, value, max_age):
        return 'nd=%s; Path=/; HttpOnly; SameSite=Lax; Max-Age=%d' % (value, max_age)

    def read_form(self):
        n = int(self.headers.get('Content-Length') or 0)
        if n > FORM_LIMIT:
            self.close_connection = True
            raise HttpError(413, '请求体过大')
        raw = self.rfile.read(n) if n else b''
        self._body_consumed = True
        parsed = urllib.parse.parse_qs(raw.decode('utf-8', 'replace'), keep_blank_values=True)
        return {k: v[0] for k, v in parsed.items()}

    def current_user(self):
        if not self.sess:
            return None
        uid = self.sess['data'].get('uid')
        for u in USERS:
            if u.get('id') == uid:
                return u
        return None

    def need_login(self):
        if self.sess and self.current_user():
            return True
        self.redirect('/login')
        return False

    # ---- 分发 ----
    def do_GET(self):
        self._dispatch('GET')

    def do_POST(self):
        self._dispatch('POST')

    def do_HEAD(self):
        self._dispatch('GET')

    def _dispatch(self, method):
        self._body_consumed = False
        self.params = ()
        self.sess = session_load(self.headers.get('Cookie'))
        split = urllib.parse.urlsplit(self.path)
        self.query = {k: v[0] for k, v in urllib.parse.parse_qs(split.query, keep_blank_values=True).items()}
        try:
            path = urllib.parse.unquote(split.path)
        except Exception:
            return self.text('路径不合法', 400)

        try:
            for rm, rx, name in COMPILED:
                if rm != method:
                    continue
                m = rx.match(path)
                if not m:
                    continue
                self.params = m.groups()
                getattr(self, name)()
                return
            self.text('404 Not Found', 404)
        except HttpError as exc:
            if exc.status == 413:
                self.html(page('上传失败', '<div class="card"><p class="err">' + esc(exc.message) +
                                 '</p><p><a href="/drive">返回</a></p></div>'), 413)
            else:
                self.text(exc.message, exc.status)
        except (BrokenPipeError, ConnectionResetError):
            self.close_connection = True
        except Exception as exc:  # noqa: BLE001
            sys.stderr.write('[error] %r\n' % (exc,))
            try:
                self.text('服务器错误', 500)
            except Exception:
                self.close_connection = True
        finally:
            if method == 'POST' and not self._body_consumed:
                self.close_connection = True

    # ---- 登录 ----
    def h_root(self):
        self.redirect('/drive' if self.sess else '/login')

    def h_version(self):
        # 正在运行的进程自报版本，用来和磁盘上的文件版本对照
        self.json({
            'version': VERSION,
            'pid': os.getpid(),
            'started': int(START_TIME),
            'uptime': int(time.time() - START_TIME),
            'users': len(USERS),
            'files': len(FILES),
            'disk': disk_space(),
        })

    def h_login_get(self):
        if self.sess:
            return self.redirect('/drive')
        self.html(page('登录 · 网盘', LOGIN_PAGE, 'h'))

    def h_login_post(self):
        form = self.read_form()
        username = (form.get('username') or '').strip()
        password = form.get('password') or ''
        user = next((u for u in USERS if u.get('username') == username), None)
        if not user or not verify_password(password, user.get('passHash')):
            return self.html(page('登录失败', login_fail_page(), 'h'), 401)
        sid, cookie = session_new({'uid': user['id'], 'uname': user['username']})
        self.redirect('/drive', extra={'Set-Cookie': self.cookie_header(cookie, SESSION_TTL)})

    def h_logout(self):
        session_drop(self.sess)
        self.redirect('/login', extra={'Set-Cookie': self.cookie_header('', 0)})

    # ---- 账号设置 ----
    def h_account_get(self):
        if not self.need_login():
            return
        user = self.current_user()
        self.html(page('账号设置', account_page(user)))

    def h_account_post(self):
        if not self.need_login():
            return
        user = self.current_user()
        form = self.read_form()
        cur = form.get('current') or ''
        new_name = (form.get('username') or '').strip()
        p1 = form.get('password') or ''
        p2 = form.get('password2') or ''

        def fail(msg):
            self.html(page('账号设置', account_page(user, msg)), 400)

        if not verify_password(cur, user.get('passHash')):
            return fail('当前密码不正确')
        if not new_name:
            return fail('账号不能为空')
        if len(new_name) > 40:
            return fail('账号最多 40 个字符')
        if any(u.get('id') != user['id'] and u.get('username') == new_name for u in USERS):
            return fail('这个账号名已被占用')
        if p1 or p2:
            if len(p1) < 4:
                return fail('新密码至少 4 位')
            if p1 != p2:
                return fail('两次输入的新密码不一致')

        with LOCK:
            user['username'] = new_name
            if p1:
                user['passHash'] = hash_password(p1)
            user['updatedAt'] = now_iso()
            persist_users()
            self.sess['data']['uname'] = new_name
        self.redirect('/drive?ok=account')

    # ---- 主目录 ----
    def h_drive(self):
        if not self.need_login():
            return
        p = self.query.get('p') or ''
        share = self.query.get('share') or ''
        ok = self.query.get('ok') == 'account'
        self.html(drive_html(self, self.sess, p, share, ok))

    # ---- 新建文件夹 ----
    def h_folder(self):
        if not self.need_login():
            return
        form = self.read_form()
        p = form.get('p') or ''
        name = (form.get('name') or '').strip()[:120]
        if name:
            with LOCK:
                FILES.append({
                    'id': new_id(),
                    'userId': self.sess['data']['uid'],
                    'parentId': p or None,
                    'name': name,
                    'type': 'folder',
                    'size': None,
                    'storedName': None,
                    'shareToken': None,
                    'createdAt': now_iso(),
                })
                persist_files()
        self.redirect('/drive' + ('?p=' + urllib.parse.quote(p) if p else ''))

    # ---- 上传 ----
    def h_upload(self):
        if not self.need_login():
            return
        fields, files = parse_multipart(self, STORE_DIR)
        self._body_consumed = True
        p = fields.get('p') or ''
        uid = self.sess['data']['uid']
        if files:
            with LOCK:
                for f in files:
                    FILES.append({
                        'id': new_id(),
                        'userId': uid,
                        'parentId': p or None,
                        'name': f['filename'] or 'unnamed',
                        'type': 'file',
                        'size': f['size'],
                        'storedName': f['stored'],
                        'shareToken': None,
                        'createdAt': now_iso(),
                    })
                persist_files()
        self.redirect('/drive' + ('?p=' + urllib.parse.quote(p) if p else ''))

    # ---- 分享 ----
    def h_share(self):
        if not self.need_login():
            return
        wants_json = (self.headers.get('X-Requested-With') == 'fetch'
                      or 'application/json' in (self.headers.get('Accept') or ''))
        form = self.read_form()
        p = form.get('p') or ''
        item = by_id(form.get('id') or '')
        if item and item.get('userId') == self.sess['data']['uid']:
            with LOCK:
                if not item.get('shareToken'):
                    item['shareToken'] = secrets.token_hex(12)
                    persist_files()
            token = item['shareToken']
            if wants_json:
                base = base_url(self.headers)
                direct = None
                if item.get('type') == 'file':
                    direct = '%s/s/%s/f/%s/%s' % (
                        base, token, item['id'],
                        urllib.parse.quote(item.get('name') or 'file', safe=''))
                return self.json({
                    'ok': True,
                    'token': token,
                    'name': item.get('name'),
                    'type': item.get('type'),
                    'url': '%s/s/%s' % (base, token),
                    'direct': direct,
                })
            q = ('p=%s&' % urllib.parse.quote(p)) if p else ''
            return self.redirect('/drive?%sshare=%s' % (q, token))
        if wants_json:
            return self.json({'ok': False, 'error': 'not found'}, 404)
        self.redirect('/drive')

    # ---- 删除 ----
    def h_delete(self):
        if not self.need_login():
            return
        form = self.read_form()
        p = form.get('p') or ''
        uid = self.sess['data']['uid']
        item = by_id(form.get('id') or '')
        if item and item.get('userId') == uid:
            doomed = [item] + descendants(uid, item['id'])
            ids = {f['id'] for f in doomed}
            with LOCK:
                global FILES
                FILES = [f for f in FILES if f['id'] not in ids]
                persist_files()
            for f in doomed:
                if f.get('storedName'):
                    try:
                        os.unlink(os.path.join(STORE_DIR, f['storedName']))
                    except OSError:
                        pass
        self.redirect('/drive' + ('?p=' + urllib.parse.quote(p) if p else ''))

    # ---- 下载 ----
    def send_stored(self, item):
        if not item or item.get('type') != 'file':
            return self.text('文件不存在', 404)
        abspath = os.path.join(STORE_DIR, item.get('storedName') or '')
        if not os.path.isfile(abspath):
            return self.text('文件已被清理', 410)
        name = item.get('name') or 'download'
        ascii_name = ''.join(c if (32 <= ord(c) < 127 and c not in '"\\') else '_' for c in name)
        disp = 'attachment; filename="%s"; filename*=UTF-8\'\'%s' % (
            ascii_name, urllib.parse.quote(name, safe=''))
        size = os.path.getsize(abspath)
        self.send_response(200)
        self.send_header('Content-Type', 'application/octet-stream')
        self.send_header('Content-Length', str(size))
        self.send_header('Content-Disposition', disp)
        self.send_header('X-Content-Type-Options', 'nosniff')
        self.end_headers()
        if self.command == 'HEAD':
            return
        with open(abspath, 'rb') as fh:
            while True:
                chunk = fh.read(1 << 16)
                if not chunk:
                    break
                self.wfile.write(chunk)

    def h_download(self):
        if not self.need_login():
            return
        item = by_id(self.params[0])
        if not item or item.get('userId') != self.sess['data']['uid']:
            return self.text('文件不存在', 404)
        self.send_stored(item)

    # ---- 公开分享 ----
    def _shared_root(self, token):
        for f in FILES:
            if f.get('shareToken') == token:
                return f
        return None

    def h_share_page(self):
        root = self._shared_root(self.params[0])
        if not root:
            return self.html(page('链接失效',
                                  '<div class="sharebox"><div class="card"><p class="err">分享链接不存在或已失效</p></div></div>',
                                  'h'), 404)
        token = root['shareToken']

        if root.get('type') == 'file':
            body = (
                '<div class="sharebox">\n'
                '<div class="card" style="text-align:center">\n'
                '<p style="font-size:16px;margin:0 0 6px">📄 ' + esc(root.get('name')) + '</p>\n'
                '<p class="dim" style="margin:0 0 18px">' + fmt_size(root.get('size')) + '</p>\n'
                '<a href="/s/' + token + '/f/' + root['id'] + '"><button type="button">下载</button></a>\n'
                '</div>\n</div>'
            )
            return self.html(page('分享文件', body, 'h'))

        total = len(descendants(root['userId'], root['id']))
        body = (
            '<div class="sharebox">\n'
            '<div class="card">\n'
            '<p style="font-size:16px;margin:0 0 6px">📁 ' + esc(root.get('name')) + '</p>\n'
            '<p class="dim" style="margin:0 0 14px">共 ' + str(total) + ' 项</p>\n'
            '<div>' + share_tree_html(root['userId'], root['id'], token, 0) + '</div>\n'
            '</div>\n</div>'
        )
        self.html(page('分享文件夹', body, 'h'))

    def h_share_download(self):
        token, item_id = self.params
        root = self._shared_root(token)
        if not root:
            return self.text('链接失效', 404)
        item = by_id(item_id)
        if not item or item.get('type') != 'file':
            return self.text('文件不存在', 404)
        inside = item['id'] == root['id'] or any(f['id'] == item['id'] for f in descendants(root['userId'], root['id']))
        if item.get('userId') != root.get('userId') or not inside:
            return self.text('无权访问', 403)
        self.send_stored(item)


# ---------- 启动 ----------

def main():
    if '--version' in sys.argv or '-v' in sys.argv:
        print(VERSION)
        return
    boot()
    server = ThreadingHTTPServer(('0.0.0.0', PORT), Handler)
    server.daemon_threads = True
    print('网盘已启动 v%s: http://127.0.0.1:%d  账号: %s  依赖: 仅 Python 标准库'
          % (VERSION, PORT, ACCOUNT[0]), flush=True)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print('\n已停止', flush=True)


if __name__ == '__main__':
    main()
