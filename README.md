# cfmon · 服务器监控面板

轻量服务器监控，跑在 **Cloudflare Workers + D1** 上，不用 Durable Objects —— 免费额度就能带 60+ 台机器，不绑卡。

## 一键部署

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/cpddli/cfmon-deploy)

1. 点上面的按钮 → 授权 GitHub → 给项目起个名字
2. 提示创建 D1 数据库时，新建一个名为 `cfmon` 的库
3. Deploy 完成后，打开分配给你的 `*.workers.dev` 地址
4. 第一次打开设置管理密码 → 「添加服务器」→ 把命令粘到 VPS 上执行

表结构会在第一次访问时自动创建，不用手动跑 SQL。

## 功能

- 实时状态卡片：CPU / 内存 / 磁盘 / 网速 / 运行时长，拖拽排序，深浅主题
- 1h / 6h / 24h 历史曲线
- 游客模式（默认开启，只读不写）
- Telegram 告警：CPU / 内存 / 网络持续高、离线、恢复上线、账单到期
- 远程重启 / 关机（agent 主动拉取指令，无需长连接）
- 免费额度统计：Workers / Pages / D1 / KV / R2 使用情况，每日 0 点可推送用量汇总
- D1 写入合并：心跳+快照+采样一笔写入，写入量由 SAMPLE_INTERVAL 一个旋钮控制

## 手动部署

```bash
npx wrangler d1 create cfmon   # 把输出的 database_id 填进 wrangler.toml
npx wrangler deploy
```

## agent

面板「添加服务器」会给出一条 `curl | sh` 命令，在 VPS 上以 root 执行即可（零依赖 shell 版；想用 Python 版加 `--agent py`）。
