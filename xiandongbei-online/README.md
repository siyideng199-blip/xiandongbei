# 鲜东北在线经营看板（对接本机 WorkBuddy 目录自动更新）

本仓库可直接部署到 **GitHub Pages / Cloudflare Pages / Vercel** 生成在线访问链接，并通过两种方式自动同步你电脑本地目录的数据：

- **你电脑上的 WorkBuddy 目录**：`D:\软件\workbuddy\WorkBuddy工作文件\2026-11-06-21-01-47（数据看板）\品牌经营日看板`

## 方案一：直接从你电脑本地文件夹自动同步上线（推荐，不依赖 WorkBuddy 分享链接）

1. 将本仓库 `git clone` 到你的 Windows 电脑（需安装 [Node.js](https://nodejs.org/) 和 [Git](https://git-scm.com/)）。
2. 测试手动同步并推送上线：双击 **`一键读取本地数据并发布.bat`**。
   - 脚本会自动在 `D:\软件\workbuddy\WorkBuddy工作文件\2026-11-06-21-01-47（数据看板）\品牌经营日看板` 下定位最新的 `data.js`、`profit.js`、`promo_share.js`、`products.js`、`insights.js`、`subsidy.js`、`ops.js`；
   - 自动做城市去「市」、京东无退单排除、SKU 括号合并、推广门店去重，并压缩成 **~505 KB** 的 `data/latest.json` + 更新 `index.html`；
   - 自动 `git commit && git push`，线上网址约 30~60 秒自动刷新为最新数据。
3. 设置每天全自动同步：右键以管理员身份运行 **`安装每天自动同步任务.bat`**（默认每天 10:45，在 WorkBuddy 早上自动更新之后执行）。

## 方案二：云端 GitHub Actions 每天定时自动同步（电脑不开机也更新）

由于 WorkBuddy 每天更新本地文件后也会自动刷新线上地址，你也可以在仓库 `Settings → Secrets and variables → Actions` 配置：
- `XDB_URL`: `https://xiandongbei-dashboard.app.workbuddy.host`
- `XDB_SHARECODE`: 你的分享码

`.github/workflows/daily-update.yml` 会每天北京时间 **11:00** 自动拉取最新数据并刷新线上看板。

## 隐私与安全建议

看板包含门店营收与成本数据，**强烈建议使用私有仓库 + Cloudflare Pages / Vercel（可加访问密码）**；如果使用免费公开 GitHub Pages，建议在对外分享前点击右上角「脱敏: 开」。
