# 鲜东北独立 Windows 自动化套件（方案 3）

完全脱离 WorkBuddy，按三平台 SOP 驱动本机 **ego 浏览器** 每天自动下载全部 9 组报表（含京准通京东推广分日报表），使用纯标准库 Python 解析合并为 V6 数据，并免 Git 直接发布到 GitHub Pages 线上看板。

- **零第三方依赖**：不需要 `npm install`、不需要 `pip install`、不需要安装 Git，只要本机有 Node.js 22+ 和 Python 3。
- **线上看板地址**：`https://siyideng199-blip.github.io/xiandongbei/xiandongbei-online/`

## 三步快速启用

1. 双击 **`0_首次初始化配置.bat`**
   - 自动检测 Node.js / Python 3，生成 `config.json`，并把你的 `GH_API_TOKEN` 写入本机 `.env.local`（已被 `.gitignore` 忽略，绝不上传）。
2. 双击 **`1_立即执行每日全自动同步.bat`**
   - 自动在 `C:/Program Files/Citro Labs/ego lite/Application/` 下查找最新版本 `ego-browser.exe`。
   - 依次运行 9 个独立 `.mjs` 下载脚本（单步失败不阻塞其他平台），写入 `daily-YYYYMMDD/每日下载与同步简报.md` 与分步日志。
   - 调用 `etl/parse_and_merge.py` 幂等合并进 `../data/latest.json` 与 `../index.html`。
   - 调用 `publish_local.mjs` 原子提交并等待 GitHub Pages 部署完成。
3. 确认首跑成功后，右键以管理员身份运行 **`2_安装每天定时任务.bat`**（默认每天 `09:30` 自动执行）。

> **小提示**：由于平台前端偶尔改版，首次实机试跑时如果某一张表报错，只需打开对应的 `C:/Users/32759/ego/daily-YYYYMMDD/<步骤名>.log` 把末尾报错发出来即可精准微调该脚本的选择器；其他成功的表不受影响。

## 目录结构

| 文件 | 职责（对应 SOP） |
| --- | --- |
| `run_daily.mjs` | 总控调度器（支持 `--date`、`--skip-download`、`--skip-publish`、`--only 01,09`、`--dry-run`） |
| `publish_local.mjs` | 免 Git 发布器（Node 22 原生 `fetch` 调用 GitHub Git Data API） |
| `config.example.json` | 路径/超时/步骤开关模板（初始化后复制为 `config.json`） |
| `master_stores.json` | 52 家标准门店、负责人、城市、别名与推广 ID 映射表 |
| `ego_scripts/_common.mjs` | 公共库：视口、弹窗清理、跨域 iframe 孤立世界、坐标日历、中文直链 `encodeUrlPath`、三层下载捕获 |
| `ego_scripts/01_meituan_daily.mjs` | 1.1 美团门店日明细（D-2~D-1）+ 商品销量（D-1） |
| `ego_scripts/02_meituan_finance.mjs` | 1.2 美团财务账户流水（当月1号~D，轮询刷新） |
| `ego_scripts/03_meituan_orders.mjs` | 1.3 美团订单分段 CSV（p4，≤15 天/段） |
| `ego_scripts/04_taobao_daily.mjs` | 2.1 淘宝门店 + 商品下载（`melody-stats-next` 孤立世界） |
| `ego_scripts/05_taobao_orders_bill.mjs` | 2.2 淘宝财务账单（`bill-download`）+ 订单下载 |
| `ego_scripts/06_taobao_promo.mjs` | 2.3 淘宝推广分店消费记录 |
| `ego_scripts/07_jd_daily_orders.mjs` | 3.1/3.2 京东门店 + 商品 + 订单 |
| `ego_scripts/08_jd_settlement.mjs` | 3.3 京东秒送账单 ZIP（独立 TaskSpace 2，不解压） |
| `ego_scripts/09_jd_promo_jzt.mjs` | 3.4 京准通推广分日报表 CSV（含滚轮 + 气泡「开始生成」） |
| `etl/parse_and_merge.py` | 零依赖增量解析合并引擎（GB18030 CSV / XLSX / ZIP 直读） |

## 常用命令行参数

```bat
node run_daily.mjs --only 09          :: 只重跑京准通推广下载并合并发布
node run_daily.mjs --skip-download    :: 不开浏览器，直接解析 raw 目录并发布
node run_daily.mjs --date 2026-12-27  :: 指定基准日期 D
node run_daily.mjs --dry-run          :: 演练模式（检查环境与分段日期）
```

## 关于 `config.json` 的成本卡路径

如果你本机维护了 `鲜东北日盈利表+日数据.xlsx`，可在 `config.json` 里填入 `"costCardXlsxPath"`，脚本会自动挂载读取；未填写时将自动保留历史利润指标并透明标记未覆盖比例。
