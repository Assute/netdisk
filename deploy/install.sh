#!/usr/bin/env bash
# 一键部署：把仓库里的 server.js 装成一个常驻服务，并接上 nginx 反代。
#
#   sudo bash deploy/install.sh app.123102.xyz
#
# 装完：
#   http://app.123102.xyz  → 网盘登录页
#   systemctl status netdisk      看服务
#   journalctl -u netdisk -f      看日志
#
# 申请证书（装完再跑）：
#   sudo certbot --nginx -d app.123102.xyz

set -euo pipefail

DOMAIN="${1:-}"
APP_DIR=/opt/netdisk
SVC_USER=netdisk
PORT=3800
SRC_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

if [[ -z "$DOMAIN" ]]; then
  echo "用法: sudo bash deploy/install.sh <你的域名>"
  exit 1
fi

if [[ $EUID -ne 0 ]]; then
  echo "需要 root：sudo bash deploy/install.sh $DOMAIN"
  exit 1
fi

NODE_BIN="$(command -v node || true)"
if [[ -z "$NODE_BIN" ]]; then
  echo "未找到 node。先装："
  echo "  curl -fsSL https://deb.nodesource.com/setup_20.x | sudo -E bash - && sudo apt install -y nodejs"
  echo "或：sudo apt install -y nodejs   （要求 >= 18）"
  exit 1
fi
NODE_MAJOR="$(node -v | sed 's/^v//' | cut -d. -f1)"
if [[ "$NODE_MAJOR" -lt 18 ]]; then
  echo "node 版本过低（$(node -v)），需要 >= 18"
  exit 1
fi
echo "==> node: $NODE_BIN ($(node -v))"

echo "==> 建运行用户 $SVC_USER"
id -u "$SVC_USER" >/dev/null 2>&1 || useradd --system --home "$APP_DIR" --shell /usr/sbin/nologin "$SVC_USER"

echo "==> 部署文件到 $APP_DIR"
mkdir -p "$APP_DIR/data" "$APP_DIR/storage"
install -m 0644 "$SRC_DIR/server.js"   "$APP_DIR/server.js"
install -m 0644 "$SRC_DIR/package.json" "$APP_DIR/package.json"
# 已有数据不动，只补权限
chown -R "$SVC_USER:$SVC_USER" "$APP_DIR"
chmod 0750 "$APP_DIR/data" "$APP_DIR/storage"

echo "==> 写 systemd 服务"
sed -e "s#/usr/bin/node#$NODE_BIN#" \
    -e "s#^Environment=PORT=3800#Environment=PORT=$PORT#" \
    "$SRC_DIR/deploy/netdisk.service" > /etc/systemd/system/netdisk.service
systemctl daemon-reload
systemctl enable netdisk >/dev/null
systemctl restart netdisk

echo "==> 等应用起来"
for i in $(seq 1 20); do
  if curl -fsS -o /dev/null "http://127.0.0.1:$PORT/login"; then break; fi
  sleep 0.5
done
if ! curl -fsS -o /dev/null "http://127.0.0.1:$PORT/login"; then
  echo "!! 应用没起来，看日志：journalctl -u netdisk -n 50 --no-pager"
  exit 1
fi
echo "    本机 http://127.0.0.1:$PORT/login 正常"

echo "==> 配置 nginx（域名：$DOMAIN）"
NGINX_CONF=/etc/nginx/sites-available/netdisk
sed "s/app\.123102\.xyz/$DOMAIN/g" "$SRC_DIR/deploy/nginx.conf" > "$NGINX_CONF"
ln -sfn "$NGINX_CONF" /etc/nginx/sites-enabled/netdisk

# Ubuntu/Debian 的默认站点会抢走 default_server，先摘掉
if [[ -L /etc/nginx/sites-enabled/default ]]; then
  rm -f /etc/nginx/sites-enabled/default
  echo "    已移除 nginx 默认站点（sites-enabled/default）"
fi

nginx -t
systemctl reload nginx

echo "==> 自检"
CODE_LOCAL="$(curl -s -o /dev/null -w '%{http_code}' "http://127.0.0.1:$PORT/login" || true)"
echo "    127.0.0.1:$PORT/login         -> $CODE_LOCAL"
CODE_DOMAIN="$(curl -s -o /dev/null -w '%{http_code}' -H "Host: $DOMAIN" "http://127.0.0.1/login" || true)"
echo "    127.0.0.1/login (Host: $DOMAIN) -> $CODE_DOMAIN"

if [[ "$CODE_DOMAIN" != "200" ]]; then
  echo
  echo "!! 反代没通。按顺序查："
  echo "   1) ls -l /etc/nginx/sites-enabled/            有没有 netdisk，指向对不对"
  echo "   2) nginx -T | grep -n server_name             域名有没有被别的 server 块吃掉"
  echo "   3) ss -ltnp | grep :$PORT                     应用在不在听"
  echo "   4) journalctl -u netdisk -n 50 --no-pager     应用有没有报错"
  exit 1
fi

echo
echo "完成。浏览器打开 http://$DOMAIN"
echo "默认账号 123456 / 123456 —— 登录后立刻去「账号设置」改掉。"
echo
echo "上 HTTPS："
echo "  sudo apt install -y certbot python3-certbot-nginx"
echo "  sudo certbot --nginx -d $DOMAIN"
