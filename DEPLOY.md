# Vericard 部署说明（给评委的随时可点链接）

目标：把 Vericard 跑在云端，得到一个公网 https 链接。项目已内置公网模式
（`KDZ_PUBLIC=1`：绑定 `0.0.0.0`、数据目录切到 `runtime-data/`，不加载本机历史材料）。

> 为什么不能静态托管：本应用是 Node 常驻服务（`server.js`）+ 服务端模型密钥 +
> 本地文件持久化，纯静态站点跑不了（详见《Vericard-2.0现状分析报告》）。

> ⚠️ 容器/ Linux 镜像必须用 **Node 24**（Dockerfile 已是 `node:24-slim`）：tesseract.js 6 的
> 依赖 wasm-feature-detect@1.10 含 `import.source` 语法，Node 22 解析不了会在 OCR 工作线程里
> 抛未捕获异常，导致整个进程退出（Render 返回 502 空响应，前端表现为 `Unexpected end of JSON input`）。
> 本机 Windows 开发走 Windows OCR 不走 tesseract.js，所以这个问题只在 Linux 部署时暴露。

## 方式一：Render（免费，最省事，推荐）

### 1) 本机初始化 Git 并推到 GitHub（GitHub 打不开时先配代理）

```bash
cd "C:\Users\鲍佳雯\Documents\ChatGPT\agent比赛\Vericard-2.0"
git init
git add -A
git commit -m "Vericard 2.0"
git branch -M main
```

在 GitHub 网页新建空仓库（不要勾 README/.gitignore），然后：

```bash
# 国内网络不稳时先走本机代理（按你实际的代理端口改；没开代理可跳过）
git config --global http.proxy http://127.0.0.1:7897
git config --global https.proxy http://127.0.0.1:7897

git remote add origin https://github.com/<你的用户名>/<仓库名>.git
git push -u origin main
```

> `.gitignore` 已排除 `node_modules/`、`data/images/`、`data/ocr/`、`data/*.json`、`data/model/` 等
> 本地数据（不会把历史截图和会话推上去）；`data/ocr-models/*.traineddata`（约 7.5 MB）会随仓库
> 提交，这是 Linux 下 OCR 必需的。`git commit` 若提示未配置身份，先执行：
> `git config --global user.name "你的名字"` 和 `git config --global user.email "你的邮箱"`。

### 2) 在 Render 创建服务

1. 到 render.com 注册（直接 GitHub 登录）→ **New → Blueprint**（会自动发现仓库里的 `render.yaml`）
   或 **New → Web Service** 手动选仓库（会自动识别 `Dockerfile`）。
2. Plan 选 **Free**；环境变量填 `DEEPSEEK_API_KEY`（可选；不填则纯本地规则运行）。
3. 其余（`KDZ_PUBLIC=1`、`PORT=8765`）已在 Dockerfile 中设置。
4. 等部署完成，得到 `https://<服务名>.onrender.com`，这就是给评委的链接。

**注意**：
- Render 免费实例 15 分钟无访问会休眠，首次打开需等 30–60 秒冷启动（之后正常）。
- 免费实例内存 512 MB：若构建日志出现内存不足（OCR 阶段被杀），需升 Starter 或改用方式二。
- 之后更新代码：`git add -A && git commit -m "update" && git push`，Render 会自动重新部署。

## 方式二：云服务器 / 任何支持 Docker 的平台

```bash
docker build -t vericard .
docker run -d --name vericard -p 8765:8765 \
  -e DEEPSEEK_API_KEY=你的key（可选） \
  -v vericard-data:/app/runtime-data \
  vericard
```

不装 Docker 也可以：

```bash
npm ci --omit=dev
KDZ_PUBLIC=1 PORT=8765 node server.js
```

前面套一层 Nginx / Caddy 反代到 8765 并配 HTTPS 即可（Caddy 一行 `reverse_proxy 127.0.0.1:8765`）。

## 方式三：本机临时预览（不用于"随时可点"）

本机先 `KDZ_PUBLIC=1 node server.js`，另开一个终端装 cloudflared 后执行
`cloudflared tunnel --url http://127.0.0.1:8765` 会得到临时 https 链接——
只适合现场演示（链接重启即变、电脑休眠即断）。

## 部署检查清单

- [ ] 打开链接出现对话页（`/` 即 `agent.html`，左侧导航为「AI 助手 / 我的卡包」）
- [ ] 无痕窗口访问正常（验证无本机 cookie 依赖）
- [ ] 上传 1 张截图 → 能读出字段（Linux 下 OCR 走 Tesseract.js，非 Windows OCR）
- [ ] 配了 `DEEPSEEK_API_KEY` 则 `/api/agent/capabilities` 返回 `deepseek: true`，
      对话页「视觉直读」勾选框可勾选；未配置时勾选框置灰，纯规则路径可用

## 公网注意事项

- **无账号体系**：拿到链接即可查看/操作该实例全部数据（会话、原图、卡包）。演示用
  独立实例没问题，**不要**把真实敏感数据放上去；演示结束可停掉服务。
- 免费实例磁盘非持久：重启后 `runtime-data/` 清空（会话/卡包丢失，属正常）。
  需要保留请挂载卷或换持久盘。
- 模型调用额度默认：每任务 6 次、每用户每天 12 次、全站每天 100 次（`KDZ_MODEL_*` 可调）。
  未配置 key / 额度耗尽 / 停用 → 自动回退本地规则路径（B 式回退）。
- 语言包：`data/ocr-models/` 下 `chi_sim.traineddata`、`eng.traineddata` 随镜像打包（约 7.5 MB）；
  若换平台上传文件丢失，先在本机 `node fetch-ocr-models.js` 重新生成再传。
