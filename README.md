# 极简网盘

一个**零依赖**的单文件个人网盘：登录、建文件夹、上传、分享下载，全在一个 `server.js` 里。不需要 `npm install`，没有 `node_modules`，没有构建步骤，没有数据库。

只用 Node 内置的 `node:http`、`node:crypto`、`node:fs`。克隆下来直接 `node server.js` 就能跑。

## 它是什么

拿来就跑的个人网盘，默认 3800 端口。

写它是为了替代"把文件塞进聊天软件再转发给自己"这套流程：想要一个自己的地方存文件，能分享个链接给别人，但不想装 Nextcloud 那套要数据库、要 Redis、要一堆容器的东西。

- **零依赖** — `package.json` 里没有 `dependencies`；`node_modules` 不存在也能跑。HTTP 服务、路由、Cookie 会话、multipart 上传解析、密码散列全部手写
- **没有数据库** — 元数据是 `data/` 下两个 JSON，文件实体落 `storage/`，随机 UUID 命名
- **没有构建** — 前端就是服务端渲染的 HTML 字符串，主页面外零 JS；上传弹窗那段内联脚本为了拿上传进度才存在
- **没有明文密码** — `crypto.scryptSync` 散列（Node 内置），会话是 HMAC 签名 Cookie，`httpOnly` + `sameSite=lax`

## 功能

| 功能 | 说明 |
|---|---|
| 登录 | 账号密码，scrypt 校验，失败 401 |
| 账号设置 | 登录后可改账号和密码，改前必须验证当前密码 |
| 文件夹 | 无限层级，面包屑导航，删除级联清理子项和磁盘文件 |
| 上传 | 拖拽或点选，多文件，XHR 带进度条，单文件默认 512MB |
| 分享 | 一键生成链接，文件和文件夹都能分享，文件夹分享页递归列出内容 |
| 下载 | 登录下载 + 分享链接公开下载，分享下载会校验祖先链防越权 |

## 启动

需要 Node.js 18 或更高。**不需要 npm install。**

```bash
git clone <this-repo>
cd netdisk
node server.js
```

打开 http://127.0.0.1:3800

- 账号：`123456`
- 密码：`123456`

可选环境变量：

```bash
PORT=8080 node server.js        # 换端口
MAX_SIZE=1048576 node server.js # 单文件上限（字节），默认 512MB
SESSION_SECRET=xxxx node server.js # 固定会话签名密钥，否则每次启动随机
```

## 目录

| 路径 | 作用 |
|---|---|
| `server.js` | 全部逻辑（HTTP 服务 + 路由 + 模板 + multipart 解析 + 会话） |
| `data/users.json` | 用户表，只存 scrypt 散列，从不存明文 |
| `data/files.json` | 文件/文件夹元数据（含分享 token） |
| `storage/` | 文件实体，落盘名是随机 UUID，不用原文件名 |

首次启动自动创建 `data/users.json` 并写入 `123456` 的散列。想换初始账号密码就删掉该文件重启，或改 `server.js` 顶部的 `ACCOUNT` 常量。

## 界面

两个操作按键在列表卡片右上角，和「全部文件」面包屑同一行，靠右对齐。

- **新建文件夹** → 弹出对话框填名字，提交走普通表单 POST `/folder`。
- **上传文件** → 弹出带拖拽区的对话框：可以把文件拖进去，也可以点一下走系统选择框；已选文件在框里列出来，点右侧 `✕` 移除。
- 点「上传 N 个文件」后，**每个文件的进度直接显示在它自己那一行的背景上**（从左往右填充，完成后转绿、失败转红），右侧显示该文件的百分比／完成／失败；弹窗底部只留整体百分比和总状态。
- 上传按体积自动分批：总大小 ≤90MB 就一次请求发完（多个文件同在一个请求里），超出才拆批。同一批里每个文件的进度按其在请求体中的字节区间换算。
- 弹窗支持点遮罩、点取消、按 `Esc` 关闭。
- 拖拽既能落在框内，也能落在页面任意位置（弹窗打开时），整页默认行为已被拦掉，不会让浏览器直接打开文件。

配色是浅色（白卡片 + 浅灰底 + 蓝色主色），配色变量集中在 `server.js` 顶部的 `CSS` 里，改 `:root` 那几行就能换主题。截图在 `screenshots/`：登录页、主目录、上传弹窗、拖入文件后、新建文件夹弹窗、账号设置页、上传中的逐行进度。

## 路由

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/` | 有会话跳 `/drive`，否则跳 `/login` |
| GET/POST | `/login` | 登录，scrypt 校验，失败返 401 |
| GET | `/logout` | 销毁会话 |
| GET/POST | `/account` | 账号设置，改账号/改密码，需验证当前密码 |
| GET | `/drive?p=<folderId>` | 目录浏览，`p` 为空表示根 |
| POST | `/folder` | 新建文件夹 `name` + `p` |
| POST | `/upload` | 上传，multipart `files`（最多 20 个）+ `p` |
| POST | `/share` | 给 `id` 生成/复用分享 token |
| POST | `/delete` | 删除，文件夹级联删子项与磁盘实体 |
| GET | `/dl/:id` | 登录用户下载 |
| GET | `/s/:token` | 公开分享页（文件给下载按钮，文件夹列树） |
| GET | `/s/:token/f/:id` | 分享范围内的下载，校验祖先链 |

## 实现要点

**没有框架，所以这些都自己写了：**

- **路由** — `route(method, '/s/:token/f/:id', handler)` 把 `:param` 编译成正则捕获组，命中后填 `ctx.params` 再调用处理函数。404 是兜底。
- **请求体** — 普通表单读进内存（上限 256KB）后交给 `URLSearchParams`；文件上传不读内存。
- **multipart 解析** — 手写流式解析器 `ByteReader`：按 boundary 定位段，头部用 `\r\n\r\n` 切开，文件段边收边写盘（`streamUntil`，只保留 `boundary.length + 2` 字节尾巴防截断），所以传 500MB 也不爆内存。
- **密码** — `crypto.scryptSync(密码, 随机盐, 64)`，存成 `scrypt$盐$散列`；校验用 `timingSafeEqual` 定时比较防时序侧信道。
- **会话** — `Map` 存内存，Cookie 是 `sid.HMAC-SHA256(sid)`；校验时先比签名再查表，篡改 sid 直接无效。7 天过期，每分钟清一次过期项。
- **文件名** — 自己解析 `Content-Disposition`，支持 RFC 5987 的 `filename*=UTF-8''...`，中文名不乱码（不用 latin1 转换）。下载响应用 `filename*=UTF-8''` + ASCII 兜底两个字段。
- **改账号密码** — `/account` 先校验当前密码，通过后才允许改；账号重名拒绝、密码低于 4 位拒绝、两次不一致拒绝。改完会话里的用户名同步更新，不用重新登录。
- **越权** — 所有写操作校验 `item.userId === 会话用户`；分享下载额外校验目标项在分享根的子树内，否则 403。
- **上限与清理** — 单文件 512MB、单次 20 个，超限返 413，并把已经写了一半的文件连同句柄一起清掉（Windows 下必须先等 `close` 事件再 `unlink`，否则删不掉）。
- **数据文件损坏** — `data/*.json` 解析失败时**不会**当空库重建，直接报错退出，避免静默丢数据；同时容忍 BOM。

## 部署到服务器

仓库里带了三个部署文件，一条命令装完：

```
deploy/install.sh      # 一键：建用户、装 systemd 服务、配 nginx 反代、自检
deploy/netdisk.service # systemd 单元（开机自启、崩溃自动重启、最小权限）
deploy/nginx.conf      # nginx server 块（域名、上传大小、反代头）
```

### 一条命令

```bash
git clone <this-repo> && cd netdisk
sudo bash deploy/install.sh app.123102.xyz
```

脚本会做这些事，每一步都打印结果：

1. 检查 `node` 存在且 >= 18
2. 建系统用户 `netdisk`，文件装到 `/opt/netdisk`
3. 写并启动 `netdisk.service`（`Restart=always`，`ProtectSystem=full`，只放开 `data/` 和 `storage/` 可写）
4. 把 `nginx.conf` 里的域名替换成你传进去的域名，装到 `sites-available` 并软链到 `sites-enabled`
5. 摘掉 Ubuntu 的默认站点（它会抢 `default_server`）
6. `nginx -t` 然后 `reload`，最后自检 `127.0.0.1:3800/login` 和带 `Host` 头访问 `127.0.0.1/login`，不通就打印排查顺序

### 上 HTTPS

```bash
sudo apt install -y certbot python3-certbot-nginx
sudo certbot --nginx -d app.123102.xyz
```

`certbot --nginx` 会自己往 server 块里插 443 监听和证书路径，并加 80 → 443 跳转，不用手写证书配置。

应用本身只监听明文 HTTP。它读 `X-Forwarded-Proto` 和 `X-Forwarded-Host`，所以配好 HTTPS 后，页面上的分享链接会自动变成 `https://你的域名/...`。

### 反代常见症状对照

| 你看到 | 原因 | 处理 |
|---|---|---|
| `Welcome to nginx!` 紫/黑字默认页 | 请求没进你的 server 块，落到 `default_server` | 检查 `server_name` 是否和地址栏域名一致；`ls -l /etc/nginx/sites-enabled/` 有没有 `netdisk`；删掉 `sites-enabled/default`；`nginx -t && systemctl reload nginx` |
| 访问任意路径都 `404` 且页面带 `<hr><center>nginx</center>` | 同上，还是 nginx 自己在答 | 同上。判断方法：正常响应会带 `X-Frame-Options: SAMEORIGIN` 头，没有这个头就说明没到 Node |
| `502 Bad Gateway` | nginx 通了但 Node 没起 | `systemctl status netdisk` / `journalctl -u netdisk -n 50` |
| 小文件能传，大文件报 `413 Request Entity Too Large` | nginx 默认 `client_max_body_size 1m` | 配置里已经写了 `512m`；自己写的话别漏 |
| 上传到一半断 | nginx 默认 `proxy_read_timeout 60s` | 配置里已开到 300s，并关掉 `proxy_request_buffering` |
| 分享链接是 `http://` 但站点是 HTTPS | 没把 `X-Forwarded-Proto` 传给应用 | 配置里已带；自己写的话别漏 |

### 手动部署（不想用脚本）

```bash
sudo mkdir -p /opt/netdisk && sudo cp server.js package.json /opt/netdisk/
cd /opt/netdisk && sudo node server.js     # 先手动跑通，确认 3800 在听
```

确认能起来之后，再照 `deploy/netdisk.service` 和 `deploy/nginx.conf` 里的内容抄到对应位置。

### 用宝塔面板的情况

宝塔生成的站点配置里**没有 `client_max_body_size`**，nginx 默认只有 1MB，所以超过 1MB 的上传一律 413。进「网站 → 设置 → 配置文件」，在 `server { }` 里补这几行：

```nginx
client_max_body_size 512m;      # 必须，否则 >1MB 上传直接 413
client_body_timeout 300s;
```

再在 `location / { }` 里补这几行：

```nginx
proxy_set_header X-Forwarded-Proto $scheme;   # 否则 HTTPS 下分享链接显示 http://
proxy_set_header X-Forwarded-Host  $host;
proxy_request_buffering off;                  # 上传边收边转，不在 nginx 落临时文件
proxy_send_timeout 300s;                      # 宝塔默认 30s，大文件容易断
```

保存后宝塔会自动 reload，或者手动 `nginx -t && nginx -s reload`。

改完可以这样验证（返回 `413` 就是没生效，返回 `401` 或 `302` 就是通了）：

```bash
head -c 3000000 /dev/zero > /tmp/3mb.bin
curl -s -o /dev/null -w '%{http_code}\n' -X POST --data-binary @/tmp/3mb.bin https://你的域名/login
```

## 已知边界

- 会话与元数据在内存 + JSON 文件，单进程；多实例要换 Redis 会话与数据库。
- 无用户注册、无回收站、无断点续传；进度条是整个请求的百分比，不是分片。
- 分享链接不可撤销，只能删条目；要撤销功能给 `shareToken` 加个 `revoke` 路由清空即可。
- HTTPS 由前面的反向代理（Nginx / Caddy）负责，服务本身只监听明文 HTTP。
