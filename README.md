# 极简网盘

一个**零依赖**的个人网盘：登录、建文件夹、上传、分享下载，全部在一个 `netdisk.py` 里。

不需要 node，不需要 pip install，不需要编译，不需要数据库。**只要有 Python 3.7+ 就能跑**，用的全是标准库。

```bash
python3 netdisk.py      # 就这一行
```

装到服务器（一条命令，进序号菜单）：

```bash
sudo bash -c "$(curl -fsSL https://raw.githubusercontent.com/Assute/netdisk/main/install.sh)"
```

## 它是什么

拿来就跑的个人网盘，默认 3800 端口。

写它是为了替代"把文件塞进聊天软件再转发给自己"这套流程：想要一个自己的地方存文件，能分享个链接给别人，但不想装 Nextcloud 那套要数据库、要 Redis、要一堆容器的东西。

- **零依赖** —— 只 import 标准库：`http.server`、`hashlib`、`hmac`、`json`、`secrets`、`os`、`re`、`urllib`。没有 requirements.txt
- **单文件** —— `netdisk.py` 一个文件包含后端、路由、模板、前端脚本、multipart 解析
- **没有数据库** —— 元数据是 `data/` 下两个 JSON，文件实体落 `storage/`，随机 ID 命名
- **没有明文口令** —— `hashlib.scrypt` 散列，会话是 HMAC 签名的 Cookie，`HttpOnly` + `SameSite=Lax`

## 安装到服务器

### 一键安装（交互菜单，推荐）

```bash
sudo bash -c "$(curl -fsSL https://raw.githubusercontent.com/Assute/netdisk/main/install.sh)"
```

一条命令，直接进序号菜单，问你装什么、域名是什么。

> 为什么不是 `curl ... | sudo bash`？因为管道会占掉标准输入，菜单读不到你敲的字，只能一路非交互装到底。用 `bash -c "$(curl ...)"` 把脚本当参数传进去，标准输入留给终端，才有交互。

### 菜单长这样

```bash
sudo bash install.sh
```

```
  [1] 安装 / 更新网盘应用（systemd 常驻）
  [2] 配置域名反向代理（nginx）
  [3] 申请 HTTPS 证书（Let's Encrypt）
  [4] 查看运行状态
  [5] 查看最近日志
  [6] 卸载
  [0] 退出
```

输入序号回车即可，每步都打印结果，装完回菜单可以接着配反代、申证书。已装过再跑 `1` 就是升级（保留 `data/` 和 `storage/`）。

| 序号 | 做什么 | 会问你什么 |
|---|---|---|
| 1 | 查 python3 → 建用户 → 装文件 → 写 systemd → 启动 → 等 `/login` 能响应 | 无 |
| 2 | 配 nginx 反代（自动识别 Debian/宝塔/conf.d 三种布局），写配置 → `nginx -t` → 重载 → 确认被加载 → 自检 | 域名 |
| 3 | 申请证书：先校验域名解析是否指向本机，再装 certbot，跑 `certbot --nginx --redirect` | 域名、邮箱（可空） |
| 4 | 服务是否 running、本机 `/login` 状态码、反代配置在不在、占用磁盘 | 无 |
| 5 | `journalctl -u netdisk -n 40` | 无 |
| 6 | 停服务、删 unit 和反代配置，问你要不要保留数据 | 两次确认 |

### 非交互一键装完（不问，直接干）

```bash
# 装应用 + 配反代
curl -fsSL https://raw.githubusercontent.com/Assute/netdisk/main/install.sh | sudo bash -s app.example.com

# 装应用 + 配反代 + 申请证书
curl -fsSL https://raw.githubusercontent.com/Assute/netdisk/main/install.sh | sudo bash -s app.example.com --cert
```

> 带域名参数又是在终端里跑的话，脚本会先问一句：`[1] 直接安装` 还是 `[2] 进入交互菜单`，不会闷头装完才发现不对劲。

### 干跑（只看要做什么，不碰系统）

```bash
bash install.sh --dry-run                    # 进菜单，所有动作只打印
bash install.sh --dry-run app.example.com    # 连反代配置内容一起打出来
```

### 安装脚本会做的检查

- `python3` 存在且 ≥ 3.7（有些机器上 `python3` 是打不开商店的占位程序，脚本会逐个真跑版本检查，不行就退回 `python` 再不行才装）
- 应用真能响应 `/login` 才继续，否则打印 `journalctl` 提示并退出
- 反代写完先 `nginx -t`，语法错就中止重载，不会把你现有站点搞挂
- 申请证书前先比对域名解析和本机公网 IP，不一致会提醒
- 装了默认站点会抢 `default_server` 时，顺手移除 `sites-enabled/default`

装完浏览器打开 `http://你的域名`，账号密码都是 `123456`，**登录后立刻去「账号设置」改掉**。

证书续期由 `certbot.timer` 自动完成，不用管。手动续期：`certbot renew`。

## 本地运行

```bash
python3 netdisk.py
# 打开 http://127.0.0.1:3800
```

默认账号 `123456` / `123456`。首次启动会自动建 `data/users.json`。

环境变量：

```bash
PORT=8080 python3 netdisk.py            # 换端口
MAX_SIZE=1048576 python3 netdisk.py     # 单文件上限（字节），默认 2GB
SESSION_SECRET=xxxx python3 netdisk.py  # 固定会话签名密钥，否则每次启动随机
```

想换初始账号密码：删掉 `data/users.json` 重启，或改 `netdisk.py` 顶部的 `ACCOUNT`。

## 文件

| 路径 | 作用 |
|---|---|
| `netdisk.py` | 全部逻辑（HTTP 服务 + 路由 + 模板 + multipart 解析 + 会话 + 密码） |
| `install.sh` | 一键安装脚本 |
| `deploy/nginx.conf` | nginx 反代模板 |
| `deploy/netdisk.service` | systemd 单元模板 |
| `data/users.json` | 用户表，只存 scrypt 散列 |
| `data/files.json` | 文件/文件夹元数据（含分享 token） |
| `storage/` | 文件实体，落盘名是随机 ID，不用原文件名 |

`data/` 和 `storage/` 是运行时生成的，删掉不影响代码，重启会自动重建（账号和文件会丢）。

## 界面

浅色主题，白卡片 + 浅灰底 + 蓝色主色，配色变量集中在 `netdisk.py` 的 `CSS` 里，改 `:root` 几行就能换。

两个操作按键在列表卡片右上角，和「全部文件」面包屑同一行：

- **新建文件夹** → 弹窗填名字，提交走普通表单
- **上传文件** → 弹窗带拖拽区：可以拖文件进去，也可以点一下走系统选择框
- **每个文件的进度显示在它自己那一行的背景上**（从左往右填充，完成转绿、失败转红），右侧显示该文件百分比／完成／失败，弹窗底部只留整体百分比
- **每个文件单独一个请求，最多 3 个并发同时传**：三个文件一起走，三行进度同时推进，各自是真实字节百分比
- 顶部显示空间用量：**我的文件 / 磁盘已用百分比（剩余 / 总共）**，配一条占用进度条
- **分享** → 点行内的「分享」，弹窗给两个链接，各带「复制」按钮（复制成功变「已复制」）：
  - **分享页** —— 打开是一个下载页面
  - **直链** —— 打开即开始下载文件，可直接丢给下载工具或贴到别处
- 弹窗支持点遮罩、点取消、按 `Esc` 关闭

公开分享页（`/s/<token>`）是居中的单卡片，只显示文件名、大小和「下载」按钮，不显示分享者信息。

截图在 `screenshots/`：

| 文件 | 内容 |
|---|---|
| `00-login.png` | 登录页 |
| `01-drive.png` | 主目录，含样例文件 |
| `02-upload-modal.png` | 上传弹窗 |
| `03-drag-files.png` | 拖入 3 个文件后 |
| `04-folder-modal.png` | 新建文件夹弹窗 |
| `05-account.png` | 账号设置页 |
| `06-upload-progress.png` | 上传中，逐行背景进度 |
| `07-share-modal.png` | 分享弹窗，分享页 + 直链都可复制 |
| `08-share-page.png` | 公开分享页（居中） |

## 路由

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/` | 有会话跳 `/drive`，否则跳 `/login` |
| GET/POST | `/login` | 登录，scrypt 校验，失败 401 |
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

**没有框架，这些都自己写了：**

- **HTTP 服务** — `ThreadingHTTPServer` + `BaseHTTPRequestHandler`，`protocol_version = 'HTTP/1.1'`，每个响应都带 `Content-Length`，POST 没读完 body 时主动 `Connection: close` 避免连接错位。
- **路由** — 方法 + 正则的表，`/s/:token/f/:id` 就是 `^/s/([^/]+)/f/([^/]+)$`，命中后把捕获组塞进 `self.params`。
- **multipart 解析** — 手写流式解析器 `BodyReader`：按 boundary 定位分段，头部用 `\r\n\r\n` 切开，文件段边收边写盘（`stream_until`，只保留 `boundary + 2` 字节尾巴防截断），所以传 500MB 也不会整包进内存。上传失败时关句柄再删半成品。
- **密码** — `hashlib.scrypt(口令, 随机盐, n=16384, r=8, p=1, dklen=64)`，存成 `scrypt$盐$散列`；校验用 `hmac.compare_digest` 定时比较。
- **会话** — 进程内 dict，Cookie 是 `sid.HMAC-SHA256(sid)`；先比签名再查表，篡改 sid 直接无效。7 天过期。
- **文件名** — 自己解析 `Content-Disposition`，支持 RFC 5987 的 `filename*=UTF-8''...`，中文名不乱码；下载响应同时给 ASCII 兜底和 `filename*=UTF-8''` 两个字段。
- **反代适配** — 读 `X-Forwarded-Proto` / `X-Forwarded-Host`，配好 HTTPS 后页面里的分享链接自动是 `https://`。
- **上限与清理** — 单文件 2GB、单次 20 个，超限 413，并把已写了一半的文件连句柄一起清掉。
- **数据文件损坏** — `data/*.json` 解析失败时直接报错退出，不当空库重建；同时容忍 BOM。

## 反代常见症状对照

| 你看到 | 原因 | 处理 |
|---|---|---|
| `Welcome to nginx!` 默认页 | 请求没进你的 server 块，落到 `default_server` | 检查 `server_name`；`ls -l /etc/nginx/sites-enabled/`；删掉 `sites-enabled/default`；`nginx -t && systemctl reload nginx` |
| 任意路径都 `404` 且页面带 `<hr><center>nginx</center>` | 同上，还是 nginx 自己在答 | 正常响应会带 `X-Frame-Options: SAMEORIGIN`，没这个头就是没到应用 |
| `502 Bad Gateway` | nginx 通了但应用没起 | `systemctl status netdisk` / `journalctl -u netdisk -n 50` |
| 小文件能传，大文件 `413` | nginx 默认 `client_max_body_size 1m` | 配置里加 `client_max_body_size 2g;` |
| 上传到一半断 | `proxy_read_timeout` / `proxy_send_timeout` 太短 | 都开到 300s，并加 `proxy_request_buffering off;` |
| 分享链接是 `http://` 但站点是 HTTPS | 没传 `X-Forwarded-Proto` | 反代加 `proxy_set_header X-Forwarded-Proto $scheme;` |

### 宝塔面板

宝塔生成的站点配置里**没有 `client_max_body_size`**。进「网站 → 设置 → 配置文件」，在 `server { }` 里加：

```nginx
client_max_body_size 2g;
client_body_timeout 300s;
```

`location / { }` 里补：

```nginx
proxy_set_header X-Forwarded-Proto $scheme;
proxy_set_header X-Forwarded-Host  $host;
proxy_request_buffering off;
proxy_send_timeout 300s;
```

改完验证（返回 `401`/`302` 是通的，`413` 说明没生效）：

```bash
head -c 3000000 /dev/zero > /tmp/3mb.bin
curl -s -o /dev/null -w '%{http_code}\n' -X POST --data-binary @/tmp/3mb.bin https://你的域名/login
```

## 已知边界

- 单进程多线程（`ThreadingHTTPServer`），受 GIL 影响，大量并发上传的吞吐不如 Go/Rust；单机自用、几个人分享完全够。
- 会话和数据都在内存 + JSON 文件，重启即登出；多实例要换成数据库和共享会话。
- 无用户注册、无回收站、无断点续传；进度是整个请求的百分比。
- 分享链接不可撤销，只能删条目；要撤销就给 `shareToken` 加个路由清空。
- 服务只监听明文 HTTP，HTTPS 由前面的反向代理负责。
- 早先有过 Node 版实现，已在 git 历史里（`git log --all -- server.js`），当前主线是 Python。
