# dsh-rayburst-dl

Rayburst（aria2-next）的 DSH 面板与工具。一套底座，两个面：

- **左侧栏「下载」面板** —— 看任务、暂停/继续/移除、「在文件夹中显示」
- **三个 AI 工具** —— `rayburst_download` / `rayburst_status` / `rayburst_wait`

所有下载都交给本机 Rayburst 执行，支持大文件与断点续传。

## 安装

```bash
dsh plugin --profile desktop install dsh-rayburst-dl
```

或在 profile 的 `package.json` 里加依赖，并把 `dsh-rayburst-dl` 加进 `dsh.profile.bundles`。

## 配置

面板右上角「设置」，或直接编辑 `~/.dsh/rayburst-dl.json`。

| 字段 | 说明 |
|---|---|
| `rpcUrl` | 留空自动读 `aria2.conf` 的端口（推荐） |
| `secret` | 留空自动读 `aria2.conf` 的 `rpc-secret` |
| `dir` | 下载目录，留空用 Rayburst 默认目录 |
| `autoStart` | Rayburst 没在跑时自动拉起，默认 `true` |
| `exePath` | `rayburst.exe` 路径，留空自动查找 |
| `extensions` | 点击拦截的扩展名白名单（当前版本仅面板用） |

默认读取位置：

```
%LOCALAPPDATA%\dev.aninsomniacy.rayburst\engine\aria2.conf
```

## 工具

| 工具 | 说明 |
|---|---|
| `rayburst_download` | 提交链接，可选等待完成，返回 gid / 文件名 / 路径 |
| `rayburst_status` | 列出全部任务，或按 gid 查单个 |
| `rayburst_wait` | 阻塞等待某个 gid 结束 |

工具描述里已经写明「下载优先用它、默认目录别自定、连不上就回退 curl + gh-proxy」，agent 看描述就知道怎么用，不需要额外的技能条目。

## 链接拦截的范围

面板和拦截器都在 **DSH 自己的页面里**生效：

- ✅ DSH 对话里渲染出来的链接（markdown、搜索结果、工具输出）
- ✅ 面板输入框粘贴链接
- ❌ 侧边栏浏览器里的页面 —— 那是独立文档，插件的点击监听够不进去
- ❌ 外部浏览器（Edge / Chrome）—— 需要装 [rayburst-connect](https://github.com/AnInsomniacy/rayburst-connect) 扩展

插件跑在 DSH 的 utility 进程里（`process.type=none`），拿不到 Electron 的 `session`，所以也没法用 `will-download` 兜住所有下载。

## 边界

- 只接受 `http` / `https`
- 不覆盖同名文件（aria2 自行加后缀）
- RPC 密钥只存在 host 侧，前端只看到掩码
- 自动拉起会显示 Rayburst 主窗口；冷启动约 3–10 秒
- 接口走 `webServer` 的 `/raydl` 前缀路由，请求必须带 `x-raydl-client: dsh`（挡跨站伪造）

## 许可

MIT
