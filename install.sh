#!/usr/bin/env bash
# 极简网盘 —— 交互式安装器
#
# 交互菜单：
#   sudo bash install.sh
#
# 一行装完（不走菜单）：
#   sudo bash install.sh app.example.com            只装应用 + 配反代
#   sudo bash install.sh app.example.com --cert     装应用 + 配反代 + 申请证书
#   curl -fsSL https://raw.githubusercontent.com/Assute/netdisk/main/install.sh | sudo bash -s app.example.com
#
# 干跑（只打印将要执行的动作，不真的改系统）：
#   bash install.sh --dry-run

set -uo pipefail

APP_DIR=/opt/netdisk
SVC_USER=netdisk
PORT="${PORT:-3800}"
STATE_FILE="$APP_DIR/.install.conf"
RAW_BASE="https://raw.githubusercontent.com/Assute/netdisk"
REPO_SLUG="Assute/netdisk"
CRT_DIR="$APP_DIR"

DRY_RUN=0
[[ "${1:-}" == "--dry-run" ]] && DRY_RUN=1 && shift

# ---------- 基础工具 ----------

c_green() { printf '\033[32m%s\033[0m' "$1"; }
c_red()   { printf '\033[31m%s\033[0m' "$1"; }
c_yellow(){ printf '\033[33m%s\033[0m' "$1"; }
c_dim()   { printf '\033[2m%s\033[0m' "$1"; }

say()  { printf '  %s\n' "$*"; }
good() { printf '  %s %s\n' "$(c_green '✓')" "$*"; }
bad()  { printf '  %s %s\n' "$(c_red '✗')" "$*"; }
step() { printf '\n%s %s\n' "$(c_green '==>')" "$*"; }

# 会改动系统的命令都走这里，配合 --dry-run
run() {
  if [[ $DRY_RUN == 1 ]]; then
    printf '  %s %s\n' "$(c_dim '[dry-run]')" "$*"
    return 0
  fi
  "$@"
}

need_root() {
  if [[ $DRY_RUN == 1 ]]; then return 0; fi
  if [[ $EUID -ne 0 ]]; then
    bad "需要 root，请用：sudo bash $0 $*"
    exit 1
  fi
}

confirm() {
  local msg="$1" ans
  read -r -p "  $msg [y/N] " ans || true
  [[ "$ans" == "y" || "$ans" == "Y" ]]
}

ask() {
  local prompt="$1" default="${2:-}" ans
  if [[ -n "$default" ]]; then
    read -r -p "  $prompt [$default]: " ans || true
    printf '%s' "${ans:-$default}"
  else
    read -r -p "  $prompt: " ans || true
    printf '%s' "$ans"
  fi
}

load_state() {
  [[ -f "$STATE_FILE" ]] && . "$STATE_FILE" 2>/dev/null || true
}

save_state() {
  local d="$1"
  [[ $DRY_RUN == 1 ]] && return 0     # 干跑不落盘
  mkdir -p "$APP_DIR" 2>/dev/null || return 0
  {
    echo "DOMAIN='$d'"
    echo "PORT='$PORT'"
  } > "$STATE_FILE" 2>/dev/null || true
}

# ---------- 组件动作 ----------

find_python() {
  local cand name
  # 注意：有些系统上 python3 是个打不开商店的占位程序，所以要逐个真跑一次版本检查
  for name in python3 python; do
    cand="$(command -v "$name" 2>/dev/null || true)"
    [[ -z "$cand" ]] && continue
    if "$cand" -c 'import sys; sys.exit(0 if sys.version_info >= (3,7) else 1)' 2>/dev/null; then
      PY="$cand"
      good "python: $PY ($("$PY" -V 2>&1))"
      return 0
    fi
  done

  step "没有可用的 python3，尝试安装"
  if command -v apt-get >/dev/null 2>&1; then
    run apt-get update -qq && run apt-get install -y -qq python3
  elif command -v dnf >/dev/null 2>&1; then
    run dnf install -y -q python3
  elif command -v yum >/dev/null 2>&1; then
    run yum install -y -q python3
  else
    bad "装不了 python3，请手动装好再重跑"
    return 1
  fi

  for name in python3 python; do
    cand="$(command -v "$name" 2>/dev/null || true)"
    [[ -z "$cand" ]] && continue
    if "$cand" -c 'import sys; sys.exit(0 if sys.version_info >= (3,7) else 1)' 2>/dev/null; then
      PY="$cand"
      good "python: $PY ($("$PY" -V 2>&1))"
      return 0
    fi
  done
  bad "python3 仍不可用（需要 3.7+）"
  return 1
}

# 从 netdisk.py 里读版本号（不依赖 python 是否可用）
file_version() {
  local f="${1:-$APP_DIR/netdisk.py}"
  [[ -f "$f" ]] || { printf '未安装'; return; }
  local v
  v="$(grep -m1 "^VERSION" "$f" 2>/dev/null | sed "s/.*'\([^']*\)'.*/\1/")"
  printf '%s' "${v:-未知}"
}

# 正在运行的进程自报版本（磁盘上的文件可能已更新但服务没重启）
running_version() {
  [[ $DRY_RUN == 1 ]] && { printf '%s' '—'; return; }
  local j
  j="$(curl -s -m 2 "http://127.0.0.1:$PORT/version" 2>/dev/null || true)"
  printf '%s' "$j" | sed -n 's/.*"version":[[:space:]]*"\([^"]*\)".*/\1/p' | head -1
}

# 查 main 的最新 commit SHA。raw.githubusercontent.com 前面有 CDN 缓存，
# 直接拉 /main/ 下的文件可能拿到旧版本；按 SHA 取是新的（实测 raw/main 会滞后）。
resolve_sha() {
  local json
  json="$(curl -fsSL -m 10 -H 'Accept: application/vnd.github+json' \
          "https://api.github.com/repos/$REPO_SLUG/commits/main" 2>/dev/null || true)"
  printf '%s' "$json" | sed -n 's/.*"sha"[[:space:]]*:[[:space:]]*"\([0-9a-f]\{40\}\)".*/\1/p' | head -1
}

fetch_source() {
  local self_dir=""
  if [[ -n "${BASH_SOURCE[0]:-}" && -f "${BASH_SOURCE[0]}" ]]; then
    self_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
  fi

  if [[ -n "$self_dir" && -f "$self_dir/netdisk.py" ]]; then
    SRC_FILE="$self_dir/netdisk.py"
    SELF_DIR="$self_dir"
    good "使用本地 netdisk.py（版本 $(file_version "$SRC_FILE")）"
    return 0
  fi

  SELF_DIR="$self_dir"
  TMP_DL="$(mktemp /tmp/netdisk.XXXXXX.py)"
  step "下载 netdisk.py"

  local sha=""
  if command -v curl >/dev/null 2>&1; then
    sha="$(resolve_sha)"
  fi

  local urls=()
  if [[ -n "$sha" ]]; then
    urls+=("$RAW_BASE/$sha/netdisk.py")
    urls+=("https://cdn.jsdelivr.net/gh/$REPO_SLUG@$sha/netdisk.py")
    say "最新提交：${sha:0:8}"
  else
    say "取不到提交号，退回 master/main 直链（可能是 CDN 缓存）"
    urls+=("https://cdn.jsdelivr.net/gh/$REPO_SLUG@main/netdisk.py")
    urls+=("$RAW_BASE/main/netdisk.py")
  fi

  if [[ $DRY_RUN == 1 ]]; then
    SRC_FILE="$TMP_DL"
    good "（干跑）将下载 ${urls[0]}"
    return 0
  fi

  local u got=0
  for u in "${urls[@]}"; do
    got=0
    if command -v curl >/dev/null 2>&1; then
      run curl -fsSL --retry 2 --retry-delay 1 -m 60 "$u" -o "$TMP_DL" 2>/dev/null && got=1
    elif command -v wget >/dev/null 2>&1; then
      run wget -q --tries=2 --timeout=30 -O "$TMP_DL" "$u" 2>/dev/null && got=1
    else
      bad "没有 curl / wget，请先 git clone 仓库再跑"
      return 1
    fi
    if [[ $got == 1 ]]; then
      # 内容自检：必须是个 Python 脚本且带 VERSION，否则说明拿到的是缓存/错误页
      if head -1 "$TMP_DL" 2>/dev/null | grep -q '^#!' && [[ "$(file_version "$TMP_DL")" != "未知" ]]; then
        SRC_FILE="$TMP_DL"
        good "已下载（版本 $(file_version "$TMP_DL")）"
        say "来源 $u"
        return 0
      fi
      say "这个地址拿到的不是有效脚本，换下一个"
    fi
  done

  bad "所有下载地址都失败了"
  return 1
}

install_app() {
  step "安装网盘应用"

  find_python || return 1
  fetch_source || return 1

  say "部署到 $APP_DIR"
  run mkdir -p "$APP_DIR/data" "$APP_DIR/storage"
  if [[ $DRY_RUN == 1 ]]; then
    printf '  %s install -m 0755 %s %s\n' "$(c_dim '[dry-run]')" "$SRC_FILE" "$APP_DIR/netdisk.py"
  else
    id -u "$SVC_USER" >/dev/null 2>&1 || useradd --system --home "$APP_DIR" --shell /usr/sbin/nologin "$SVC_USER"
    install -m 0755 "$SRC_FILE" "$APP_DIR/netdisk.py"
    chown -R "$SVC_USER:$SVC_USER" "$APP_DIR"
    chmod 0750 "$APP_DIR/data" "$APP_DIR/storage"
  fi
  if [[ $DRY_RUN != 1 && ! -f "$APP_DIR/netdisk.py" ]]; then
    bad "文件没装上：$APP_DIR/netdisk.py 不存在"
    return 1
  fi
  good "文件就位（版本 $(file_version "$APP_DIR/netdisk.py")）"

  say "写 systemd 服务"
  if [[ $DRY_RUN == 1 ]]; then
    printf '  %s cat > /etc/systemd/system/netdisk.service\n' "$(c_dim '[dry-run]')"
  else
    cat > /etc/systemd/system/netdisk.service <<EOF
[Unit]
Description=mini-netdisk (Python 标准库个人网盘)
After=network.target

[Service]
Type=simple
WorkingDirectory=$APP_DIR
ExecStart=$PY $APP_DIR/netdisk.py
Environment=PORT=$PORT
Restart=always
RestartSec=2
User=$SVC_USER
Group=$SVC_USER
NoNewPrivileges=true
PrivateTmp=true
ProtectSystem=full
ProtectHome=true
ReadWritePaths=$APP_DIR/data $APP_DIR/storage

[Install]
WantedBy=multi-user.target
EOF
    systemctl daemon-reload
    systemctl enable netdisk >/dev/null 2>&1 || true
    systemctl restart netdisk
  fi
  if [[ $DRY_RUN != 1 ]] && ! systemctl cat netdisk >/dev/null 2>&1; then
    bad "systemd 单元没注册成功，检查 /etc/systemd/system/netdisk.service"
    return 1
  fi
  good "服务已注册"

  say "等待应用响应"
  local ok=0 i
  for i in $(seq 1 30); do
    if [[ $DRY_RUN == 1 ]]; then ok=1; break; fi
    if "$PY" - "$PORT" <<'PYCHECK' >/dev/null 2>&1
import sys, urllib.request
urllib.request.urlopen('http://127.0.0.1:%s/login' % sys.argv[1], timeout=2).read(1)
PYCHECK
    then ok=1; break; fi
    sleep 0.5
  done
  if [[ $ok != 1 ]]; then
    bad "应用没起来，看日志：journalctl -u netdisk -n 50 --no-pager"
    return 1
  fi
  good "本机 http://127.0.0.1:$PORT/login 正常"

  # 文件版本 vs 运行版本：不一致说明服务没真正重启，是最常见的"更新了但没生效"
  local fv rv
  fv="$(file_version "$APP_DIR/netdisk.py")"
  rv="$(running_version)"
  if [[ -n "$rv" && "$rv" != "$fv" ]]; then
    bad "运行中的还是 $rv，文件已是 $fv —— 服务没重启成功"
    say "手动执行： systemctl restart netdisk"
    return 1
  fi
  good "运行版本 $rv（文件 $fv）"
  return 0
}

nginx_style() {
  if [[ -d /etc/nginx/sites-available && -d /etc/nginx/sites-enabled ]]; then
    echo debian
  elif [[ -d /www/server/panel/vhost/nginx ]]; then
    echo baota
  elif [[ -d /etc/nginx/conf.d ]]; then
    echo confd
  else
    echo none
  fi
}

# nginx 常装在 /usr/sbin，普通用户 PATH 里没有，sudo bash 也可能继承不到，
# 所以除了 command -v 还要直接找常见路径
find_nginx() {
  local c p
  NGINX_BIN=""
  if p="$(command -v nginx 2>/dev/null)" && [[ -n "$p" ]]; then
    NGINX_BIN="$p"; return 0
  fi
  for c in /usr/sbin/nginx /usr/local/sbin/nginx /usr/local/nginx/sbin/nginx /www/server/nginx/sbin/nginx; do
    if [[ -x "$c" ]]; then NGINX_BIN="$c"; return 0; fi
  done
  return 1
}

# nginx -t 会因为日志目录/pid 目录缺失直接失败（certbot --nginx 会因此报插件错误）。
# 这里先补目录，失败时按报错里 open() 的路径再补一次。
ensure_nginx_ok() {
  local out p
  mkdir -p /var/log/nginx /var/lib/nginx /run 2>/dev/null || true
  out="$("${NGINX_BIN:-nginx}" -t 2>&1)"
  if [[ $? -eq 0 ]]; then
    return 0
  fi
  local fixed=0
  while IFS= read -r p; do
    [[ -z "$p" ]] && continue
    if mkdir -p "$(dirname "$p")" 2>/dev/null; then
      say "已补建目录 $(dirname "$p")"
      fixed=1
    fi
  done < <(printf '%s\n' "$out" | sed -n 's/.*open() "\([^"]*\)" failed.*/\1/p')
  [[ $fixed == 1 ]] || return 1
  out="$("${NGINX_BIN:-nginx}" -t 2>&1)"
  [[ $? -eq 0 ]] || { printf '%s\n' "$out" | sed 's/^/    /'; return 1; }
  return 0
}

install_nginx() {
  if command -v apt-get >/dev/null 2>&1; then
    run apt-get update -qq && run apt-get install -y -qq nginx
  elif command -v dnf >/dev/null 2>&1; then
    run dnf install -y -q nginx
  elif command -v yum >/dev/null 2>&1; then
    run yum install -y -q nginx
  else
    bad "没有可用的包管理器，装不了 nginx"
    return 1
  fi
  # 有些包不会自动起服务
  if [[ $DRY_RUN != 1 ]] && command -v systemctl >/dev/null 2>&1; then
    systemctl enable nginx >/dev/null 2>&1 || true
    systemctl start nginx >/dev/null 2>&1 || true
  fi
}

# 判断 nginx 实际加载的配置里有没有我们的 server_name
nginx_has_server() {
  "${NGINX_BIN:-nginx}" -T 2>/dev/null | grep -qE "^[[:space:]]*server_name[[:space:]]+$1([[:space:]]|;)" && return 0
  return 1
}

# 列出所有声明了这个域名的配置文件（重复 server_name 时 nginx 只用第一个）
server_blocks_for() {
  local domain="$1"
  "${NGINX_BIN:-nginx}" -T 2>/dev/null | awk -v d="$domain" '
    /^# configuration file / { f = $4; sub(/:$/, "", f) }
    /^[ \t]*server_name[ \t]/ { if (index($0, d)) print f }
  ' | awk '!seen[$0]++'
}

# 上传体积自检：真发 2MB 上去，看是被 nginx 挡住还是到了应用
probe_body_limit() {
  local domain="$1" tmp code
  tmp="$(mktemp /tmp/nb.XXXXXX)"
  head -c 2097152 /dev/zero > "$tmp" 2>/dev/null || dd if=/dev/zero of="$tmp" bs=1M count=2 2>/dev/null
  if [[ -n "$domain" ]]; then
    code="$(curl -s -o /dev/null -m 25 -w '%{http_code}' -H "Host: $domain" \
            --data-binary "@$tmp" "http://127.0.0.1/login" 2>/dev/null || true)"
  else
    code="$(curl -s -o /dev/null -m 25 -w '%{http_code}' \
            --data-binary "@$tmp" "http://127.0.0.1:$PORT/login" 2>/dev/null || true)"
  fi
  rm -f "$tmp"
  if [[ "$code" == "413" ]]; then
    printf '%s' "$(c_red '被拒（2MB 就 413，说明 client_max_body_size 没生效）')"
    return 1
  fi
  printf '%s' "$(c_green "通过（2MB 请求返回 $code）")"
  return 0
}

# 有些机器上 nginx.conf 里 sites-enabled 的 include 被注释掉了，
# 光写文件不生效。这里发现没加载就自动退回 conf.d。
ensure_loaded() {
  local domain="$1"
  if nginx_has_server "$domain"; then
    good "配置已被 nginx 加载"
    return 0
  fi

  say "配置没被 nginx 加载（多半是 nginx.conf 没 include sites-enabled）"
  if [[ -d /etc/nginx/conf.d ]]; then
    say "改用 /etc/nginx/conf.d/netdisk.conf"
    nginx_conf_body "$domain" > /etc/nginx/conf.d/netdisk.conf
    rm -f /etc/nginx/sites-enabled/netdisk 2>/dev/null || true
    if ! "${NGINX_BIN:-nginx}" -t 2>&1 | sed 's/^/    /'; then
      bad "conf.d 版本也有语法错误"
      return 1
    fi
    systemctl reload nginx 2>/dev/null || "${NGINX_BIN:-nginx}" -s reload 2>/dev/null || true
    if nginx_has_server "$domain"; then
      good "已改用 conf.d 并加载成功"
      return 0
    fi
  fi

  bad "写了配置但 nginx 始终没加载它"
  say "当前 nginx 认到的 server_name："
  "${NGINX_BIN:-nginx}" -T 2>/dev/null | grep -E '^[[:space:]]*server_name' | sed 's/^/    /' || true
  say "nginx.conf 里的 include："
  grep -nE '^[[:space:]]*include' /etc/nginx/nginx.conf 2>/dev/null | sed 's/^/    /' || true
  return 1
}

nginx_conf_body() {
  local domain="$1"
  cat <<EOF
server {
    listen 80;
    listen [::]:80;
    server_name $domain;

    client_max_body_size 2g;
    client_body_timeout 300s;

    location / {
        proxy_pass http://127.0.0.1:$PORT;
        proxy_http_version 1.1;
        proxy_set_header Host              \$host;
        proxy_set_header X-Real-IP         \$remote_addr;
        proxy_set_header X-Forwarded-For   \$proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto \$scheme;
        proxy_set_header X-Forwarded-Host  \$host;
        proxy_request_buffering off;
        proxy_read_timeout 300s;
        proxy_send_timeout 300s;
    }
}
EOF
}

configure_nginx() {
  local domain="${1:-}" saved="${2:-}"
  [[ -z "$saved" ]] && { load_state; saved="${DOMAIN:-}"; }
  if [[ -z "$domain" ]]; then
    domain="$(ask '域名（回车保持当前）' "${saved:-app.example.com}")"
  fi
  [[ -z "$domain" ]] && { bad "域名不能为空"; return 1; }
  if [[ -n "$saved" && "$saved" != "$domain" ]]; then
    say "域名从 $saved 改成 $domain"
    say "旧的 nginx 配置会被覆盖；证书要为新域名重新申请（菜单 3）"
    if [[ -f "/www/server/panel/vhost/nginx/$saved.conf" ]]; then
      say "宝塔旧配置仍存在：/www/server/panel/vhost/nginx/$saved.conf（建议删掉或改 server_name）"
    fi
  fi
  if [[ "$domain" == *example.com* || "$domain" == *example.org* ]]; then
    bad "“$domain” 看着是占位域名，不是你的真实域名"
    say "换成你自己的再试（比如 app.你的域名.xyz）"
    if ! confirm "仍然用它继续？"; then return 1; fi
  fi

  if ! find_nginx; then
    bad "没找到 nginx"
    if [[ $DRY_RUN == 1 ]]; then
      say "（干跑：这里会询问是否安装 nginx）"
      printf '\n'
      nginx_conf_body "$domain" | sed 's/^/    /'
      printf '\n'
      save_state "$domain"
      return 0
    fi
    if confirm "要现在安装 nginx 吗？（apt/dnf/yum）"; then
      install_nginx || { bad "nginx 安装失败"; return 1; }
      if ! find_nginx; then
        bad "装完仍找不到 nginx，请手动确认路径"
        return 1
      fi
      good "nginx 装好了：$NGINX_BIN（$("$NGINX_BIN" -v 2>&1 | sed 's#.*/##')）"
    else
      say "跳过反代，可以直接访问：http://服务器IP:$PORT"
      save_state "$domain"
      return 0
    fi
  fi
  say "nginx：$NGINX_BIN"

  local style; style="$(nginx_style)"
  if [[ "$style" == "none" && $DRY_RUN == 1 ]]; then
    say "（本机没有 nginx，dry-run 只展示将要写入的内容）"
    printf '\n'
    nginx_conf_body "$domain" | sed 's/^/    /'
    printf '\n'
    save_state "$domain"
    return 0
  fi
  step "配置 nginx 反代（$style 风格，域名 $domain）"

  case "$style" in
    debian)
      if [[ $DRY_RUN == 1 ]]; then
        printf '  %s 写 /etc/nginx/sites-available/netdisk 并软链到 sites-enabled\n' "$(c_dim '[dry-run]')"
      else
        nginx_conf_body "$domain" > /etc/nginx/sites-available/netdisk
        ln -sfn /etc/nginx/sites-available/netdisk /etc/nginx/sites-enabled/netdisk
        if [[ -L /etc/nginx/sites-enabled/default ]]; then
          rm -f /etc/nginx/sites-enabled/default
          say "已移除默认站点（它抢 default_server）"
        fi
      fi
      ;;
    baota)
      local conf="/www/server/panel/vhost/nginx/$domain.conf"
      say "检测到宝塔面板，写入 $conf"
      if [[ $DRY_RUN == 1 ]]; then
        printf '  %s 写 %s\n' "$(c_dim '[dry-run]')" "$conf"
      else
        nginx_conf_body "$domain" > "$conf"
      fi
      say "$(c_dim '注意：宝塔面板里改配置会覆盖此文件，之后请在面板里编辑')"
      ;;
    confd)
      if [[ $DRY_RUN == 1 ]]; then
        printf '  %s 写 /etc/nginx/conf.d/netdisk.conf\n' "$(c_dim '[dry-run]')"
      else
        nginx_conf_body "$domain" > /etc/nginx/conf.d/netdisk.conf
      fi
      ;;
    *)
      bad "找不到 nginx 配置目录，手改吧"
      return 1
      ;;
  esac

  step "校验并重载 nginx"
  if [[ $DRY_RUN == 1 ]]; then
    printf '  %s "${NGINX_BIN:-nginx}" -t && systemctl reload nginx\n' "$(c_dim '[dry-run]')"
    save_state "$domain"
    return 0
  fi
  if ! ensure_nginx_ok; then
    bad "nginx 配置自检不通过，已中止重载"
    return 1
  fi
  "${NGINX_BIN:-nginx}" -t 2>&1 | sed 's/^/    /'
  systemctl reload nginx 2>/dev/null || "${NGINX_BIN:-nginx}" -s reload 2>/dev/null || true
  good "nginx 已重载"

  # 确认这份配置真的被加载了；没加载就自动退回 conf.d
  ensure_loaded "$domain" || return 1

  local code hdr has_app_hdr
  code="$(curl -s -o /dev/null -w '%{http_code}' -H "Host: $domain" "http://127.0.0.1/login" || true)"
  hdr="$(curl -sI -H "Host: $domain" "http://127.0.0.1/login" 2>/dev/null || true)"
  if echo "$hdr" | grep -qi 'x-frame-options'; then has_app_hdr=1; else has_app_hdr=0; fi

  # 重复 server_name 检查：多个块抢同一域名时，nginx 只用第一个，
  # 我们写的 client_max_body_size / 反代头可能完全不生效
  local blocks nblocks
  blocks="$(server_blocks_for "$domain")"
  nblocks="$(printf '%s\n' "$blocks" | grep -c . 2>/dev/null || echo 0)"
  if [[ "${nblocks:-0}" -gt 1 ]]; then
    bad "有 $nblocks 个 server 块都在处理 $domain，nginx 只用第一个"
    printf '%s\n' "$blocks" | sed 's/^/      /'
    say "这会让 client_max_body_size、X-Forwarded-Proto 等设置不生效"
    say "修法：把多余的那份删掉，或改它的 server_name，然后 "${NGINX_BIN:-nginx}" -s reload"
  fi

  # 上传体积自检：真发 2MB，确认没被 1MB 默认值挡住
  printf '  上传体积  '
  if ! probe_body_limit "$domain"; then
    printf '\n'
    say "  常见原因："
    say "    1) 生效的是另一个 server 块（见上面列出的文件），里面没有 client_max_body_size"
    say "    2) nginx.conf 的 http{} 里限制了体积，而该块没有覆盖"
    say "    3) 站点前面还有一层 CDN 限制单请求体积"
    printf '\n'
    save_state "$domain"
    return 1
  fi
  printf '\n'

  if [[ "$code" == "200" ]]; then
    good "反代自检通过（带 Host 头访问 127.0.0.1/login 返回 200）"
    say "访问地址：http://$domain"
  elif [[ "$code" == "301" || "$code" == "302" || "$code" == "308" ]]; then
    good "反代自检通过（HTTP 返回 $code 跳转到 HTTPS）"
    say "访问地址：https://$domain"
  else
    bad "反代自检返回 $code"
    if [[ $has_app_hdr == 1 ]]; then
      say "响应带了应用自己的头，说明到了应用但路径不对"
      say "  检查 systemctl status netdisk，以及 nginx 里 proxy_pass 端口是否为 $PORT"
    else
      say "响应没有应用的头，说明还是 nginx 自己在答"
      say "  当前 nginx 认到的 server_name："
      "${NGINX_BIN:-nginx}" -T 2>/dev/null | grep -E '^[[:space:]]*server_name' | sed 's/^/    /' || true
      say "  enabled 目录："
      ls -l /etc/nginx/sites-enabled/ 2>/dev/null | sed 's/^/    /' || true
      say "  conf.d 目录："
      ls -l /etc/nginx/conf.d/ 2>/dev/null | sed 's/^/    /' || true
    fi
    return 1
  fi

  save_state "$domain"
  return 0
}

public_ip() {
  local ip=""
  command -v curl >/dev/null 2>&1 && ip="$(curl -fsS --max-time 5 https://api.ipify.org 2>/dev/null || true)"
  [[ -z "$ip" ]] && command -v curl >/dev/null 2>&1 && ip="$(curl -fsS --max-time 5 https://ifconfig.me 2>/dev/null || true)"
  printf '%s' "$ip"
}

resolve_ip() {
  local d="$1" ip=""
  if command -v getent >/dev/null 2>&1; then
    ip="$(getent hosts "$d" | awk '{print $1; exit}')"
  fi
  [[ -z "$ip" ]] && command -v dig >/dev/null 2>&1 && ip="$(dig +short "$d" A | head -1)"
  [[ -z "$ip" ]] && command -v nslookup >/dev/null 2>&1 && ip="$(nslookup "$d" 2>/dev/null | awk '/^Address: /{print $2; exit}')"
  printf '%s' "$ip"
}

ensure_certbot() {
  if command -v certbot >/dev/null 2>&1; then
    good "certbot 已安装（$(certbot --version 2>&1)）"
    return 0
  fi
  step "安装 certbot"
  if command -v apt-get >/dev/null 2>&1; then
    run apt-get update -qq
    run apt-get install -y -qq certbot python3-certbot-nginx
  elif command -v dnf >/dev/null 2>&1; then
    run dnf install -y -q certbot python3-certbot-nginx
  elif command -v yum >/dev/null 2>&1; then
    run yum install -y -q certbot python3-certbot-nginx
  else
    bad "装不了 certbot，请手动安装后重试"
    return 1
  fi
  if [[ $DRY_RUN != 1 ]] && ! command -v certbot >/dev/null 2>&1; then
    bad "certbot 安装后仍不可用"
    return 1
  fi
  good "certbot 就绪"
  return 0
}

issue_cert() {
  local domain="${1:-}" saved=""
  load_state
  saved="${DOMAIN:-}"
  if [[ -z "$domain" ]]; then
    domain="$(ask '要申请证书的域名（回车保持当前）' "${saved:-}")"
  fi
  [[ -z "$domain" ]] && { bad "域名不能为空"; return 1; }

  step "申请 HTTPS 证书（$domain）"

  if ! find_nginx; then
    bad "没装 nginx，certbot --nginx 用不了"
    say "先跑菜单第 2 项配好反代"
    return 1
  fi

  # 域名解析校验：解析不到本机就别白跑（dry-run 跳过，不依赖网络）
  if [[ $DRY_RUN == 0 ]]; then
    local want have
    want="$(resolve_ip "$domain")"
    have="$(public_ip)"
    if [[ -z "$want" ]]; then
      bad "域名 $domain 解析不到 IP"
      say "先去 DNS 加一条 A 记录指向本机，再回来申请"
      return 1
    fi
    good "域名解析到 $want"
    if [[ -n "$have" && "$want" != "$have" ]]; then
      bad "解析到的 $want 和本机公网 IP $have 不一致"
      if ! confirm "仍然继续申请？"; then return 1; fi
    fi
  else
    say "（dry-run 跳过 DNS 校验）"
  fi

  ensure_certbot || return 1

  # certbot --nginx 会先跑 nginx -t，不通过就直接报插件错误
  if ! ensure_nginx_ok; then
    bad "nginx 配置自检不通过，certbot 无法工作"
    say "常见原因：/var/log/nginx 等目录缺失。可手动执行："
    say "  mkdir -p /var/log/nginx && ${NGINX_BIN:-nginx} -t"
    return 1
  fi
  good "nginx 配置自检通过"

  local email
  email="$(ask '邮箱（用于证书到期通知，可留空）')"

  if [[ $DRY_RUN == 1 ]]; then
    printf '  %s certbot --nginx -d %s --redirect\n' "$(c_dim '[dry-run]')" "$domain"
    return 0
  fi

  local args=(--nginx -d "$domain" --redirect --agree-tos --non-interactive)
  if [[ -n "$email" ]]; then
    args+=(-m "$email")
  else
    args+=(--register-unsafely-without-email)
  fi

  say "运行 certbot（首次可能要十几秒）"
  if ! certbot "${args[@]}" 2>&1 | sed 's/^/    /'; then
    bad "证书申请失败"
    say "常见原因："
    say "  1) 80 端口没放行（云服务器安全组 / 防火墙）"
    say "  2) 域名还没解析到本机，或 DNS 未生效"
    say "  3) 同一域名申请次数过多，触发了 Let's Encrypt 频率限制"
    say "  4) nginx 自身 -t 不通过（比如日志目录缺失），certbot 插件会直接报 MisconfigurationError"
    return 1
  fi
  good "证书已签发并自动配置到 nginx"

  local code
  code="$(curl -s -o /dev/null -w '%{http_code}' "https://$domain/login" 2>/dev/null || true)"
  if [[ "$code" == "200" ]]; then
    good "HTTPS 自检通过：https://$domain/login 返回 200"
  else
    bad "HTTPS 自检返回 $code，检查 "${NGINX_BIN:-nginx}" -T 里的 ssl_certificate 路径"
  fi
  say "证书会自动续期（systemd timer: certbot.timer）"
  return 0
}

show_status() {
  load_state
  local domain="${DOMAIN:-}"
  step "运行状态"

  if [[ $DRY_RUN == 1 ]]; then
    printf '  %s systemctl status netdisk\n' "$(c_dim '[dry-run]')"
    return 0
  fi

  if [[ ! -f /etc/systemd/system/netdisk.service ]]; then
    bad "还没安装（没有 netdisk.service），先选 1"
    return 1
  fi

  printf '  服务      %s\n' "$(svc_state)"
  printf '  开机自启  %s\n' "$(svc_enabled)"

  local code
  code="$(http_code "http://127.0.0.1:$PORT/login")"
  if [[ "$code" == "200" ]]; then
    printf '  本机访问  http://127.0.0.1:%s/login  返回 %s\n' "$PORT" "$(c_green '200 正常')"
  elif [[ "$code" == "000" ]]; then
    printf '  本机访问  http://127.0.0.1:%s/login  %s\n' "$PORT" "$(c_red '连不上')"
  else
    printf '  本机访问  http://127.0.0.1:%s/login  返回 %s\n' "$PORT" "$(c_red "$code")"
  fi

  if find_nginx; then
    printf '  nginx     %s，%s\n' "$("${NGINX_BIN:-nginx}" -v 2>&1 | sed 's#.*/##')" "$(nginx_style_cn)"
    printf '  反向代理  %s\n' "$(proxy_state "$domain")"
    printf '  上传体积  %s\n' "$(probe_body_limit "$domain" 2>&1)"
    if [[ -n "$domain" ]]; then
      local blocks; blocks="$(server_blocks_for "$domain")"
      local nb; nb="$(printf '%s\n' "$blocks" | grep -c . 2>/dev/null || echo 0)"
      if [[ "${nb:-0}" -gt 1 ]]; then
        printf '  %s\n' "$(c_yellow "注意：有 $nb 个 server 块抢 $domain（nginx 只用第一个）")"
        printf '%s\n' "$blocks" | sed 's/^/            /'
      fi
    fi
  else
    printf '  nginx     %s\n' "$(c_dim '未安装')"
  fi

  if [[ -n "$domain" ]]; then
    printf '  域名      %s\n' "$domain"
    printf '  证书      %s\n' "$(cert_state "$domain")"
    local hcode; hcode="$(http_code "https://$domain/login")"
    if [[ "$hcode" == "200" ]]; then
      printf '  外网 HTTPS https://%s/login  返回 %s\n' "$domain" "$(c_green '200 正常')"
    else
      printf '  外网 HTTPS https://%s/login  %s\n' "$domain" "$(c_dim "未启用或返回 $hcode")"
    fi
  else
    printf '  域名      %s\n' "$(c_dim '未设置')"
  fi

  printf '  安装目录  %s\n' "$APP_DIR"
  printf '  占用磁盘  %s\n' "$(data_size)"
  printf '  磁盘剩余  %s\n' "$(df -h "$APP_DIR" 2>/dev/null | awk 'NR==2{print $4"（已用 "$5"）"}')"
  printf '  构成      数据 %s，文件 %s\n' "$(du -sh "$APP_DIR/data" 2>/dev/null | awk '{print $1}')" \
                            "$(du -sh "$APP_DIR/storage" 2>/dev/null | awk '{print $1}')"
  return 0
}

show_logs() {
  step "最近 40 行日志"
  if [[ $DRY_RUN == 1 ]]; then
    printf '  %s journalctl -u netdisk -n 40\n' "$(c_dim '[dry-run]')"
    return 0
  fi
  journalctl -u netdisk -n 40 --no-pager 2>/dev/null | sed 's/^/    /'
  return 0
}

# 谁在监听这个端口（判断是不是有别的进程抢着跑旧代码）
port_owner() {
  if command -v ss >/dev/null 2>&1; then
    ss -ltnp 2>/dev/null | awk -v pat=":$PORT\$" '$4 ~ pat {print "    " $0}'
  elif command -v netstat >/dev/null 2>&1; then
    netstat -ltnp 2>/dev/null | awk -v pat=":$PORT " '$4 ~ pat {print "    " $0}'
  else
    printf '    （没有 ss / netstat）\n'
  fi
}

diagnose() {
  step "诊断信息（把这些发给维护者）"
  if [[ $DRY_RUN == 1 ]]; then
    printf '  %s 干跑不采集\n' "$(c_dim '[dry-run]')"
    return 0
  fi
  load_state
  printf '  时间         %s\n' "$(date '+%Y-%m-%d %H:%M:%S')"
  printf '  系统         %s\n' "$(uname -srm 2>/dev/null || echo unknown)"
  printf '  python       %s\n' "$(command -v python3 || echo '未安装')"
  printf '  应用目录     %s\n' "$APP_DIR"
  printf '  文件版本     %s\n' "$(file_version)"
  printf '  运行版本     %s\n' "$(running_version)"
  printf '  域名         %s\n' "${DOMAIN:-未设置}"
  printf '  占用磁盘     %s\n' "$(data_size)"
  printf '\n  监听 %s：\n' "$PORT"
  port_owner

  printf '\n  /version 返回：\n'
  local vjson
  vjson="$(curl -s -m 3 "http://127.0.0.1:$PORT/version" 2>/dev/null || true)"
  if [[ -z "$vjson" ]]; then
    printf '    （空 —— 说明 3800 上跑的不是新版，或者压根没在跑）\n'
  else
    printf '    %s\n' "$vjson"
  fi

  printf '\n  文件里的新版标记：\n'
  local m c
  for m in 'm-share' 'js-share' 'no-store' 'VERSION'; do
    c="$(grep -c "$m" "$APP_DIR/netdisk.py" 2>/dev/null || true)"
    printf '    %-10s %s 处\n' "$m" "${c:-0}"
  done

  printf '\n  反向代理：%s\n' "$(proxy_state "${DOMAIN:-}")"
  if find_nginx; then
    printf '  nginx 位置：%s\n' "$NGINX_BIN"
    local blocks nb
    blocks="$(server_blocks_for "${DOMAIN:-}")"
    nb="$(printf '%s\n' "$blocks" | grep -c . 2>/dev/null || true)"
    printf '  抢域名的 server 块：%s 个\n' "${nb:-0}"
    printf '%s\n' "$blocks" | sed 's/^/    /'
  else
    printf '  nginx 位置：未找到（已查 /usr/sbin /usr/local/sbin /www/server/nginx/sbin）\n'
  fi

  if command -v systemctl >/dev/null 2>&1; then
    printf '\n  systemd 状态：\n'
    systemctl status netdisk --no-pager -l 2>&1 | sed -n '1,10p' | sed 's/^/    /'
    printf '\n  最近日志：\n'
    journalctl -u netdisk -n 15 --no-pager 2>/dev/null | sed 's/^/    /'
  fi
  printf '\n'
  return 0
}

do_uninstall() {
  step "卸载"
  if ! confirm "确认卸载？应用文件和反向代理配置会被移除"; then
    say "已取消"
    return 0
  fi
  local keep=0
  if confirm "保留 uploaded 文件和数据（data/ storage/）？"; then keep=1; fi

  if [[ $DRY_RUN == 1 ]]; then
    printf '  %s systemctl stop/disable netdisk，删除 unit 与反代配置\n' "$(c_dim '[dry-run]')"
    return 0
  fi

  systemctl stop netdisk 2>/dev/null || true
  systemctl disable netdisk 2>/dev/null || true
  rm -f /etc/systemd/system/netdisk.service
  systemctl daemon-reload

  rm -f /etc/nginx/sites-enabled/netdisk /etc/nginx/sites-available/netdisk /etc/nginx/conf.d/netdisk.conf 2>/dev/null || true
  load_state
  [[ -n "${DOMAIN:-}" ]] && rm -f "/www/server/panel/vhost/nginx/${DOMAIN}.conf" 2>/dev/null || true
  find_nginx && { "${NGINX_BIN:-nginx}" -t >/dev/null 2>&1 && systemctl reload nginx 2>/dev/null; } || true

  if [[ $keep == 1 ]]; then
    say "已保留 $APP_DIR/data 和 $APP_DIR/storage"
  else
    rm -rf "$APP_DIR"
  fi
  good "已卸载"
  return 0
}

# 显示宽度：ASCII 算 1，中文算 2（printf 的 %-Ns 按字节算，中文会错位）
disp_width() {
  local s="$1" w=0 i c
  for (( i = 0; i < ${#s}; i++ )); do
    c="${s:i:1}"
    case "$c" in
      [!-~]*) w=$((w + 2)) ;;
      *)      w=$((w + 1)) ;;
    esac
  done
  printf '%d' "$w"
}

# label <文字> [目标宽度]  —— 目前未使用，留作以后需要动态对齐时用
label() {
  local s="$1" target="${2:-10}" w pad
  w="$(disp_width "$s")"
  pad=$((target - w))
  (( pad < 0 )) && pad=0
  printf '%s%*s' "$s" "$pad" ''
}

svc_state() {
  if [[ ! -f /etc/systemd/system/netdisk.service ]]; then
    printf '未安装'
    return
  fi
  if [[ $DRY_RUN == 1 ]]; then
    printf '（干跑不查询）'
    return
  fi
  local st pid
  st="$(systemctl is-active netdisk 2>/dev/null || echo unknown)"
  pid="$(systemctl show -p MainPID --value netdisk 2>/dev/null || echo 0)"
  case "$st" in
    active)   printf '%s' "$(c_green "运行中（进程 $pid）")" ;;
    inactive) printf '%s' "$(c_red '已停止')" ;;
    failed)   printf '%s' "$(c_red '启动失败')" ;;
    activating) printf '正在启动…' ;;
    *)        printf '%s' "$(c_red "状态未知（$st）")" ;;
  esac
}

svc_enabled() {
  local e
  e="$(systemctl is-enabled netdisk 2>/dev/null || echo unknown)"
  case "$e" in
    enabled)  printf '%s' "$(c_green '已启用')" ;;
    disabled) printf '未启用' ;;
    *)        printf '未知' ;;
  esac
}

nginx_style_cn() {
  case "$(nginx_style)" in
    debian) printf 'Debian 布局（sites-enabled）' ;;
    baota)  printf '宝塔面板（vhost）' ;;
    confd)  printf 'conf.d 布局' ;;
    *)      printf '未找到配置目录' ;;
  esac
}

http_code() {
  local url="$1"; shift
  if [[ $DRY_RUN == 1 ]]; then printf '%s' '—'; return; fi
  local code
  code="$(curl -s -o /dev/null -m 2 -w '%{http_code}' "$@" "$url" 2>/dev/null || true)"
  printf '%s' "${code:-000}"
}

proxy_state() {
  local domain="$1"
  if [[ ! -f /etc/systemd/system/netdisk.service && -z "$domain" ]]; then
    printf '未配置'
    return
  fi
  local found=""
  [[ -f /etc/nginx/sites-enabled/netdisk ]] && found="/etc/nginx/sites-enabled/netdisk"
  [[ -z "$found" && -f /etc/nginx/conf.d/netdisk.conf ]] && found="/etc/nginx/conf.d/netdisk.conf"
  [[ -z "$found" && -n "$domain" && -f "/www/server/panel/vhost/nginx/$domain.conf" ]] && found="宝塔 vhost"
  if [[ -z "$found" ]]; then
    printf '未配置'
    return
  fi
  if [[ -z "$domain" ]]; then
    printf '已配置（未记录域名）'
    return
  fi

  local code redirect
  code="$(http_code "http://127.0.0.1/login" -H "Host: $domain")"
  redirect="$(curl -s -o /dev/null -m 2 -w '%{redirect_url}' -H "Host: $domain" "http://127.0.0.1/login" 2>/dev/null || true)"
  case "$code" in
    200)
      printf '%s' "$(c_green '已生效')" ;;
    301|302|307|308)
      if [[ "${redirect:-}" == https://* ]]; then
        printf '%s' "$(c_green '已生效（HTTP 跳 HTTPS）')"
      else
        printf '%s' "$(c_yellow "跳转到 ${redirect:-未知}")"
      fi ;;
    000)
      printf '%s' "$(c_red '连接失败')" ;;
    *)
      printf '%s' "$(c_red "配置在但返回 $code")" ;;
  esac
}

cert_state() {
  local domain="$1"
  if [[ -z "$domain" ]]; then
    printf '无域名'
    return
  fi
  local f="/etc/letsencrypt/live/$domain/cert.pem"
  if [[ ! -f "$f" ]]; then
    printf '未申请'
    return
  fi
  local end=""
  command -v openssl >/dev/null 2>&1 && end="$(openssl x509 -enddate -noout -in "$f" 2>/dev/null | cut -d= -f2)"
  if [[ -n "$end" ]]; then
    printf '%s' "$(c_green "已签发") 到期 $end"
  else
    printf '%s' "$(c_green '已签发')"
  fi
}

data_size() {
  [[ $DRY_RUN == 1 ]] && { printf '%s' '—'; return; }
  if [[ -d "$APP_DIR" ]]; then
    du -sh "$APP_DIR" 2>/dev/null | awk '{print $1}'
  else
    printf '未安装'
  fi
}

# ---------- 菜单 ----------

banner() {
  load_state
  local domain="${DOMAIN:-}"
  printf '\n'
  printf '  %s\n' "$(c_green '极简网盘 · 安装器')"
  printf '  %s\n' "$(c_dim '零依赖 · Python 标准库 · 不需要 node')"
  printf '\n'
  printf '  服务    %s\n' "$(svc_state)"
  local fv rv
  fv="$(file_version)"
  rv="$(running_version)"
  if [[ -n "$rv" && "$rv" != "—" && "$fv" != "未安装" && "$rv" != "$fv" ]]; then
    printf '  版本    %s\n' "$(c_yellow "文件 $fv / 运行 $rv（不一致，服务没重启？）")"
  elif [[ -n "$rv" && "$rv" != "—" ]]; then
    printf '  版本    %s\n' "$rv"
  else
    printf '  版本    %s\n' "$fv"
  fi
  if [[ $DRY_RUN == 1 ]]; then
    printf '  本机    %s\n' "http://127.0.0.1:$PORT/login（干跑不探测）"
  else
    local code; code="$(http_code "http://127.0.0.1:$PORT/login")"
    if [[ "$code" == "200" ]]; then
      printf '  本机    %s\n' "http://127.0.0.1:$PORT/login  $(c_green '正常')"
    elif [[ "$code" == "000" ]]; then
      printf '  本机    %s\n' "http://127.0.0.1:$PORT/login  $(c_red '连不上')"
    else
      printf '  本机    %s\n' "http://127.0.0.1:$PORT/login  返回 $(c_red "$code")"
    fi
  fi
  if [[ -n "$domain" ]]; then
    printf '  域名    %s\n' "$domain"
    printf '  反向代理 %s\n' "$(proxy_state "$domain")"
    printf '  证书    %s\n' "$(cert_state "$domain")"
  else
    printf '  域名    %s\n' "$(c_dim '未设置（选 2 配置）')"
    printf '  反向代理 %s\n' "$(proxy_state '')"
  fi
  printf '  占用磁盘 %s\n' "$(data_size)"
  printf '\n'
}

menu_loop() {
  while true; do
    banner
    printf '  [1] 安装 / 更新网盘应用（systemd 常驻）\n'
    printf '  [2] 配置域名反向代理（nginx）\n'
    printf '  [3] 申请 HTTPS 证书（Let'\''s Encrypt）\n'
    printf '  [4] 查看运行状态\n'
    printf '  [5] 查看最近日志\n'
    printf '  [6] 卸载\n'
    printf '  [0] 退出\n\n'

    local choice
    read -r -p "  请输入序号: " choice || { printf '\n'; return 0; }
    case "$choice" in
      1) install_app ;;
      2) configure_nginx "" "" ;;
      3) issue_cert "" ;;
      4) show_status ;;
      5) show_logs ;;
      6) do_uninstall ;;
      0|q|Q) printf '\n'; return 0 ;;
      "") ;;
      *) bad "没有这个序号：$choice" ;;
    esac
    printf '\n'
    read -r -p "  回车返回菜单…" _ || return 0
  done
}

# ---------- 入口 ----------

DOMAIN="${1:-}"
CERT_FLAG=0
for a in "$@"; do [[ "$a" == "--cert" ]] && CERT_FLAG=1; done
[[ -n "${DOMAIN:-}" ]] && [[ "$DOMAIN" == --* ]] && DOMAIN=""
[[ -n "${DOMAIN:-}" ]] && shift

if [[ $DRY_RUN == 1 && -z "${DOMAIN:-}" ]]; then
  printf '%s\n' "$(c_dim '[dry-run] 不修改系统，只打印动作')"
fi

if [[ -z "${DOMAIN:-}" ]]; then
  need_root
  if [[ ! -t 0 && $DRY_RUN == 0 ]]; then
    printf '用法: sudo bash install.sh <域名> [--cert]\n'
    printf '   或直接运行进入交互菜单: sudo bash install.sh\n'
    exit 1
  fi
  menu_loop
  exit $?
fi

# 带了域名参数时，如果是交互终端，先问一句：直装 还是 进菜单
if [[ -n "${DOMAIN:-}" && -t 0 && $DRY_RUN == 0 ]]; then
  printf '\n  检测到参数：%s\n' "$DOMAIN"
  printf '  [1] 直接安装（非交互，一路装到底）\n'
  printf '  [2] 进入交互菜单（一项一项来）\n\n'
  read -r -p "  请选择 [1]: " _mode || _mode="1"
  if [[ "${_mode:-1}" == "2" ]]; then
    need_root
    menu_loop
    exit $?
  fi
fi

need_root "$DOMAIN"
install_app || exit 1
configure_nginx "$DOMAIN" || exit 1
if [[ $CERT_FLAG == 1 ]]; then
  issue_cert "$DOMAIN" || exit 1
fi

printf '\n'
printf '  %s\n' "$(c_green '安装完成')"
load_state
printf '    网址     : http://%s\n' "${DOMAIN}"
[[ $CERT_FLAG == 1 ]] && printf '    网址(SSL): https://%s\n' "${DOMAIN}"
printf '    默认账号 : 123456\n'
printf '    默认密码 : 123456   %s\n' "$(c_dim '← 登录后立刻去「账号设置」改掉')"
printf '    数据目录 : %s/data  %s/storage\n' "$APP_DIR" "$APP_DIR"
printf '    服务管理 : systemctl {status|restart|stop} netdisk\n'
printf '    再进菜单 : sudo bash install.sh\n\n'
exit 0
