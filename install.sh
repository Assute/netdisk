#!/usr/bin/env bash
# 极简网盘 —— 一键安装（不需要 node，不需要 pip，只要 python3）
#
# 用法一（仓库里跑）：
#   sudo bash install.sh app.example.com
#
# 用法二（不下载仓库，直接一行）：
#   curl -fsSL https://raw.githubusercontent.com/Assute/netdisk/main/install.sh | sudo bash -s app.example.com
#
# 装完：
#   浏览器打开 http://你的域名
#   systemctl status netdisk        看服务
#   journalctl -u netdisk -f        看日志

set -euo pipefail

DOMAIN="${1:-}"
APP_DIR=/opt/netdisk
SVC_USER=netdisk
PORT="${PORT:-3800}"
RAW_BASE="https://raw.githubusercontent.com/Assute/netdisk/main"

if [[ -z "$DOMAIN" ]]; then
  echo "用法: sudo bash install.sh <你的域名>"
  echo "   或直接 IP 访问也可以，niginx 那步会跳过：sudo bash install.sh 1.2.3.4"
  exit 1
fi

if [[ $EUID -ne 0 ]]; then
  echo "需要 root：sudo bash install.sh $DOMAIN"
  exit 1
fi

# ---------- 1. 找 python3 ----------
PY="$(command -v python3 || command -v python || true)"
if [[ -z "$PY" ]]; then
  echo "==> 没找到 python3，尝试安装"
  if command -v apt-get >/dev/null 2>&1; then
    apt-get update -qq && apt-get install -y -qq python3
  elif command -v dnf >/dev/null 2>&1; then
    dnf install -y -q python3
  elif command -v yum >/dev/null 2>&1; then
    yum install -y -q python3
  else
    echo "!! 装不了 python3，请手动安装后重跑"
    exit 1
  fi
  PY="$(command -v python3)"
fi

if ! "$PY" -c 'import sys; sys.exit(0 if sys.version_info >= (3,7) else 1)'; then
  echo "!! python 版本过低：$("$PY" -V 2>&1)，需要 3.7+"
  exit 1
fi
echo "==> python: $PY ($("$PY" -V 2>&1))"

# ---------- 2. 准备源文件 ----------
SELF_DIR=""
if [[ -n "${BASH_SOURCE[0]:-}" && -f "${BASH_SOURCE[0]}" ]]; then
  SELF_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
fi

TMP_SRC=""
cleanup() { [[ -n "$TMP_SRC" && -f "$TMP_SRC" ]] && rm -f "$TMP_SRC" || true; }
trap cleanup EXIT

if [[ -n "$SELF_DIR" && -f "$SELF_DIR/netdisk.py" ]]; then
  SRC_FILE="$SELF_DIR/netdisk.py"
  echo "==> 使用本地 netdisk.py"
else
  TMP_SRC="$(mktemp /tmp/netdisk.XXXXXX.py)"
  echo "==> 下载 netdisk.py"
  if command -v curl >/dev/null 2>&1; then
    curl -fsSL "$RAW_BASE/netdisk.py" -o "$TMP_SRC"
  elif command -v wget >/dev/null 2>&1; then
    wget -qO "$TMP_SRC" "$RAW_BASE/netdisk.py"
  else
    echo "!! 没有 curl / wget，无法下载。请先 git clone 仓库再跑本脚本"
    exit 1
  fi
  SRC_FILE="$TMP_SRC"
fi

# ---------- 3. 装文件 ----------
echo "==> 部署到 $APP_DIR"
id -u "$SVC_USER" >/dev/null 2>&1 || useradd --system --home "$APP_DIR" --shell /usr/sbin/nologin "$SVC_USER"
mkdir -p "$APP_DIR/data" "$APP_DIR/storage"
install -m 0755 "$SRC_FILE" "$APP_DIR/netdisk.py"
chown -R "$SVC_USER:$SVC_USER" "$APP_DIR"
chmod 0750 "$APP_DIR/data" "$APP_DIR/storage"

# ---------- 4. systemd ----------
echo "==> 安装 systemd 服务"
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

echo "==> 等应用启动"
OK=0
for _ in $(seq 1 30); do
  if "$PY" - "$PORT" <<'PYCHECK' >/dev/null 2>&1
import sys, urllib.request
port = sys.argv[1]
urllib.request.urlopen('http://127.0.0.1:%s/login' % port, timeout=2).read(1)
PYCHECK
  then OK=1; break; fi
  sleep 0.5
done
if [[ "$OK" != "1" ]]; then
  echo "!! 应用没起来，看日志：journalctl -u netdisk -n 50 --no-pager"
  exit 1
fi
echo "    本机 http://127.0.0.1:$PORT/login 正常"

# ---------- 5. nginx（可选） ----------
NGINX_BIN="$(command -v nginx || true)"
if [[ -z "$NGINX_BIN" ]]; then
  echo "==> 没装 nginx，跳过反向代理"
  echo "    直接访问：http://服务器IP:$PORT"
elif [[ -d /etc/nginx/sites-enabled ]]; then
  echo "==> 配置 nginx（Debian/Ubuntu 风格）"
  if [[ -f "$SELF_DIR/deploy/nginx.conf" ]]; then
    sed "s/app\.123102\.xyz/$DOMAIN/g" "$SELF_DIR/deploy/nginx.conf" > /etc/nginx/sites-available/netdisk
  else
    cat > /etc/nginx/sites-available/netdisk <<EOF
server {
    listen 80;
    server_name $DOMAIN;
    client_max_body_size 512m;
    client_body_timeout 300s;
    location / {
        proxy_pass http://127.0.0.1:$PORT;
        proxy_http_version 1.1;
        proxy_set_header Host \$host;
        proxy_set_header X-Real-IP \$remote_addr;
        proxy_set_header X-Forwarded-For \$proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto \$scheme;
        proxy_set_header X-Forwarded-Host \$host;
        proxy_request_buffering off;
        proxy_read_timeout 300s;
        proxy_send_timeout 300s;
    }
}
EOF
  fi
  ln -sfn /etc/nginx/sites-available/netdisk /etc/nginx/sites-enabled/netdisk
  [[ -L /etc/nginx/sites-enabled/default ]] && rm -f /etc/nginx/sites-enabled/default && echo "    已移除默认站点"
  nginx -t && systemctl reload nginx && echo "    nginx 已重载"
  CODE=$(curl -s -o /dev/null -w '%{http_code}' -H "Host: $DOMAIN" "http://127.0.0.1/login" || true)
  if [[ "$CODE" == "200" ]]; then
    echo "    反代自检通过（http://127.0.0.1/login 带 Host 头返回 200）"
  else
    echo "!! 反代自检返回 $CODE，检查 nginx -T | grep -n server_name"
  fi
else
  echo "==> 检测到非标准 nginx（可能是宝塔面板），不自动改配置"
  echo "    请把下面这段放进站点配置文件，然后 nginx -s reload："
  echo
  sed -n '/^server {/,/^}/p' "$SELF_DIR/deploy/nginx.conf" 2>/dev/null | sed "s/app\.123102\.xyz/$DOMAIN/g" || true
  echo
  echo "    最少必须有： client_max_body_size 512m;"
fi

echo
echo "──────────────────────────────────────────────"
echo " 安装完成"
echo "   网址     : http://$DOMAIN"
echo "   默认账号 : 123456"
echo "   默认密码 : 123456      ← 登录后立刻去「账号设置」改掉"
echo "   数据目录 : $APP_DIR/data  和  $APP_DIR/storage"
echo "   服务管理 : systemctl {status|restart|stop} netdisk"
echo
echo " 上 HTTPS："
echo "   apt install -y certbot python3-certbot-nginx && certbot --nginx -d $DOMAIN"
echo "──────────────────────────────────────────────"
