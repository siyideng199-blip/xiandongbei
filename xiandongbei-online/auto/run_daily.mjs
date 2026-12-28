#!/usr/bin/env node
/**
 * 鲜东北每日自动下载 + 增量解析 + 免 Git 自动发布总控调度器（方案 3）
 *
 * 参数：
 *   --date YYYY-MM-DD   指定“今天 D”（默认北京时间今天）
 *   --skip-download     跳过 ego 浏览器下载，直接解析 daily-YYYYMMDD/raw 已有文件
 *   --skip-publish      跳过推送 GitHub Pages
 *   --only 01,09        只执行指定编号的下载步骤
 *   --dry-run           仅生成上下文、探测环境并输出简报骨架，不启动浏览器或发布
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { execFileSync, spawnSync } from "node:child_process";
import { getBeijingDates, splitDateRanges, ymdToCompact } from "./ego_scripts/_common.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ONLINE_DIR = path.resolve(__dirname, "..");

const ALL_STEPS = [
  { id: "01_meituan_daily", label: "美团·门店日明细 + 商品销量", platform: "美团外卖" },
  { id: "02_meituan_finance", label: "美团·财务账户流水（结算源）", platform: "美团外卖" },
  { id: "03_meituan_orders", label: "美团·订单明细分段 CSV（≤15天）", platform: "美团外卖" },
  { id: "04_taobao_daily", label: "淘宝·门店日明细 + 商品销量", platform: "淘宝闪购" },
  { id: "05_taobao_orders_bill", label: "淘宝·财务账单 + 订单下载", platform: "淘宝闪购" },
  { id: "06_taobao_promo", label: "淘宝·分店消费记录（推广）", platform: "淘宝闪购" },
  { id: "07_jd_daily_orders", label: "京东·门店 + 商品 + 订单", platform: "京东外卖" },
  { id: "08_jd_settlement", label: "京东·秒送结算订单明细 ZIP", platform: "京东外卖" },
  { id: "09_jd_promo_jzt", label: "京东·京准通推广分日报表 CSV", platform: "京东外卖" },
];

function parseArgs(argv) {
  const opts = { date: null, skipDownload: false, skipPublish: false, only: null, dryRun: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--date" && argv[i + 1]) opts.date = argv[++i];
    else if (a === "--skip-download") opts.skipDownload = true;
    else if (a === "--skip-publish") opts.skipPublish = true;
    else if (a === "--only" && argv[i + 1]) opts.only = argv[++i].split(",").map((s) => s.trim()).filter(Boolean);
    else if (a === "--dry-run") opts.dryRun = true;
  }
  return opts;
}

function loadConfig() {
  const cfgPath = path.join(__dirname, "config.json");
  const exPath = path.join(__dirname, "config.example.json");
  const src = fs.existsSync(cfgPath) ? cfgPath : exPath;
  return JSON.parse(fs.readFileSync(src, "utf8"));
}

function cmpSemver(a, b) {
  const pa = a.split(".").map((n) => parseInt(n, 10) || 0);
  const pb = b.split(".").map((n) => parseInt(n, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pb[i] || 0) - (pa[i] || 0);
    if (d !== 0) return d;
  }
  return 0;
}

function findEgoExe(cfg) {
  if (cfg.egoExeOverride && fs.existsSync(cfg.egoExeOverride)) {
    return cfg.egoExeOverride;
  }
  const appDir = cfg.egoApplicationDir || "C:/Program Files/Citro Labs/ego lite/Application";
  if (!fs.existsSync(appDir)) return null;
  const direct = path.join(appDir, "ego-browser.exe");
  if (fs.existsSync(direct)) return direct;
  const vers = fs
    .readdirSync(appDir, { withFileTypes: true })
    .filter((d) => d.isDirectory() && /^\d+(\.\d+)+$/.test(d.name))
    .map((d) => d.name)
    .sort(cmpSemver);
  for (const v of vers) {
    const candidate = path.join(appDir, v, "ego-browser.exe");
    if (fs.existsSync(candidate)) return candidate;
  }
  return null;
}

function findPython() {
  for (const cmd of ["python", "python3"]) {
    try {
      const r = spawnSync(cmd, ["--version"], { encoding: "utf8" });
      if (r.status === 0) return cmd;
    } catch {}
  }
  return null;
}

function formatBytes(n) {
  if (n == null || !Number.isFinite(n)) return "—";
  if (n >= 1024 * 1024) return `${(n / 1024 / 1024).toFixed(2)} MB`;
  if (n >= 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${n} B`;
}

function writeBrief(ctx, stepResults, etlSummary, publishStatus) {
  const lines = [
    `# 鲜东北每日自动下载与同步简报（${ctx.dates.D}）`,
    "",
    `- 运行模式：${ctx.dryRun ? "演练 (--dry-run)" : "正式运行"}`,
    `- 日期口径：今天 \`D=${ctx.dates.D}\` ｜ 昨天 \`D-1=${ctx.dates.D1}\` ｜ 前天 \`D-2=${ctx.dates.D2}\` ｜ 月度区间 \`${ctx.dates.monthStartOfD1} ~ ${ctx.dates.D1}\``,
    `- 任务空间：\`${ctx.spaceName}\`（京东结算独立空间：\`${ctx.jdBillSpaceName}\`）`,
    `- 美团订单分段：${ctx.meituanOrderSegments.map((s) => `\`${s.start}~${s.end}\``).join("、")}`,
    `- ego-browser：${ctx.egoExe || "未检测到（Windows 实机运行时自动定位）"}`,
    "",
    "## 下载明细",
    "",
    "| 步骤 | 状态 | 文件全名 | 大小 | 行数 | 日期范围 | 来源页签 | 备注 / 原因 |",
    "| --- | --- | --- | ---: | ---: | --- | --- | --- |",
  ];

  for (const sr of stepResults) {
    const files = Array.isArray(sr.files) && sr.files.length ? sr.files : [null];
    for (const f of files) {
      if (!f) {
        lines.push(
          `| ${sr.stepId} | ${sr.status} | — | — | — | ${sr.dateRange || "—"} | ${sr.sourceTab || "—"} | ${sr.note || sr.error || "—"} |`
        );
      } else {
        lines.push(
          `| ${sr.stepId} | ${sr.status} | \`${f.name}\` | ${formatBytes(f.size)} | ${f.rows ?? "—"} | ${f.dateRange || sr.dateRange || "—"} | ${f.sourceTab || sr.sourceTab || "—"} | ${f.note || sr.note || "—"} |`
        );
      }
    }
  }

  lines.push("", "## 解析合并与发布结果", "");
  if (etlSummary) {
    lines.push(
      `- **ETL 合并**：${etlSummary.ok ? "成功" : "失败"} ｜ 日度范围 \`${etlSummary.date_min || "—"} ~ ${etlSummary.date_max || "—"}\`（${etlSummary.days || "—"} 天）`,
      `- **已处理原始文件数**：${etlSummary.processed_files ?? 0} ｜ **京东推广费接入**：${etlSummary.jd_promo_available ? "是" : "否"}`
    );
  } else {
    lines.push("- **ETL 合并**：已跳过");
  }
  lines.push(`- **线上发布**：${publishStatus}`);

  const briefPath = path.join(ctx.dailyDir, "每日下载与同步简报.md");
  fs.writeFileSync(briefPath, lines.join("\n") + "\n", "utf8");
  return briefPath;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const cfg = loadConfig();
  const dates = getBeijingDates(opts.date);
  const workRoot = opts.dryRun ? path.join(__dirname, "_dry_run") : (cfg.workRootDir || path.join(__dirname, "runs"));
  const dailyDir = path.join(workRoot, `daily-${dates.compactD}`);
  const rawDir = path.join(dailyDir, "raw");
  fs.mkdirSync(rawDir, { recursive: true });

  const egoExe = findEgoExe(cfg);
  const maxSpan = Number(cfg.maxOrderSpanDays) || 15;
  const ctx = {
    createdAt: new Date().toISOString(),
    dryRun: opts.dryRun,
    dates,
    spaceName: `鲜东北每日下载-${dates.compactD}`,
    jdBillSpaceName: `鲜东北京东账单-${dates.compactD}`,
    dailyDir,
    rawDir,
    onlineDir: ONLINE_DIR,
    egoExe,
    config: cfg,
    meituanOrderSegments: splitDateRanges(dates.monthStartOfD1, dates.D1, maxSpan),
  };

  const ctxPath = path.join(dailyDir, "run_context.json");
  fs.writeFileSync(ctxPath, JSON.stringify(ctx, null, 2), "utf8");
  console.log(`[RUN] dailyDir=${dailyDir}`);
  console.log(`[RUN] D=${dates.D} D1=${dates.D1} D2=${dates.D2} MT_SEGS=${ctx.meituanOrderSegments.length}`);

  const enabledSteps = ALL_STEPS.filter((s) => {
    if (opts.only) return opts.only.some((k) => s.id === k || s.id.startsWith(k));
    return cfg.stepsEnabled?.[s.id] !== false;
  });

  const stepResults = [];
  if (opts.dryRun) {
    for (const s of enabledSteps) {
      stepResults.push({ stepId: s.id, status: "演练跳过", sourceTab: s.platform, dateRange: `${dates.monthStartOfD1}~${dates.D1}`, files: [], note: `脚本就绪: ego_scripts/${s.id}.mjs` });
    }
  } else if (opts.skipDownload) {
    console.log("[RUN] --skip-download: 跳过浏览器下载阶段");
    for (const s of enabledSteps) {
      stepResults.push({ stepId: s.id, status: "已跳过", sourceTab: s.platform, files: [], note: "--skip-download" });
    }
  } else {
    if (!egoExe) {
      throw new Error(
        `未找到 ego-browser.exe（已查找 ${cfg.egoApplicationDir}）。请在 auto/config.json 填写 egoExeOverride 路径。`
      );
    }
    const timeoutMs = Math.max(5, Number(cfg.stepTimeoutMinutes) || 20) * 60 * 1000;
    for (const s of enabledSteps) {
      const scriptPath = path.join(__dirname, "ego_scripts", `${s.id}.mjs`);
      const fileUrl = pathToFileURL(scriptPath).href;
      // 严格遵照 SOP 0.1：使用 nodejs -e "await import('file:///...')" 调用
      const cmdExpr = `await import('${fileUrl.replace(/\\/g, "/")}')`;
      console.log(`\n[STEP] 开始 ${s.id} (${s.label})`);
      const res = spawnSync(egoExe, ["nodejs", "-e", cmdExpr], {
        env: { ...process.env, XDB_CTX: ctxPath },
        timeout: timeoutMs,
        stdio: "inherit",
      });
      const resultFile = path.join(dailyDir, `${s.id}.result.json`);
      if (fs.existsSync(resultFile)) {
        stepResults.push(JSON.parse(fs.readFileSync(resultFile, "utf8")));
      } else if (res.status === 0) {
        stepResults.push({ stepId: s.id, status: "完成", sourceTab: s.platform, files: [], note: "未生成 result.json" });
      } else {
        stepResults.push({
          stepId: s.id,
          status: "失败",
          sourceTab: s.platform,
          files: [],
          error: res.error?.message || `退出码 ${res.status}`,
        });
      }
    }
  }

  let etlSummary = null;
  if (!opts.dryRun) {
    const py = findPython();
    if (!py) throw new Error("未检测到 Python 3，请先安装 Python 3 并加入 PATH");
    const etlScript = path.join(__dirname, "etl", "parse_and_merge.py");
    const summaryPath = path.join(dailyDir, "etl_summary.json");
    const pyArgs = [
      etlScript,
      "--raw-dir", rawDir,
      "--base-json", path.join(ONLINE_DIR, "data", "latest.json"),
      "--master", path.join(__dirname, "master_stores.json"),
      "--out-json", path.join(ONLINE_DIR, "data", "latest.json"),
      "--out-html", path.join(ONLINE_DIR, "index.html"),
      "--summary-out", summaryPath,
    ];
    if (cfg.costCardXlsxPath && fs.existsSync(cfg.costCardXlsxPath)) {
      pyArgs.push("--cost-card", cfg.costCardXlsxPath);
    }
    console.log("\n[ETL] 开始解析原始导出并增量合并 V6 数据...");
    try {
      execFileSync(py, pyArgs, { stdio: "inherit" });
      if (fs.existsSync(summaryPath)) etlSummary = JSON.parse(fs.readFileSync(summaryPath, "utf8"));
      const calScript = path.join(__dirname, "etl", "calibrate_mt_promo.py");
      if (fs.existsSync(calScript)) {
        try {
          console.log("\n[ETL] 正在按美团账户流水独立校准 12 月推广费...");
          execFileSync(py, [calScript, "--json", path.join(ONLINE_DIR, "data", "latest.json")], { stdio: "inherit" });
        } catch (ce) {
          console.warn("[ETL][WARN] 美团推广费校准跳过（不阻塞发布）:", ce.message);
        }
      }
      try {
        console.log("\n[ETL] 正在生成 V6.5 深度经营分析预计算节点...");
        execFileSync(
          process.execPath,
          [
            path.join(__dirname, "etl", "build_deep_analytics.mjs"),
            "--json", path.join(ONLINE_DIR, "data", "latest.json"),
            "--html", path.join(ONLINE_DIR, "index.html"),
          ],
          { stdio: "inherit" }
        );
      } catch (de) {
        console.warn("[ETL][WARN] 深度分析预计算失败（不阻塞发布）:", de.message);
      }
    } catch (e) {
      etlSummary = { ok: false, error: e.message };
      console.error("[ETL][ERR]", e.message);
    }
  }

  let publishStatus = "已跳过";
  if (opts.dryRun) {
    publishStatus = "演练模式不发布";
  } else if (!opts.skipPublish && (!etlSummary || etlSummary.ok !== false)) {
    console.log("\n[PUBLISH] 开始免 Git 发布至 GitHub Pages...");
    try {
      execFileSync(
        process.execPath,
        [path.join(__dirname, "publish_local.mjs"), `data: daily auto sync ${dates.D1}`],
        { stdio: "inherit" }
      );
      publishStatus = "已发布并完成 GitHub Pages 部署";
    } catch (e) {
      publishStatus = `发布失败：${e.message}`;
      console.error("[PUBLISH][ERR]", e.message);
    }
  } else if (opts.skipPublish) {
    publishStatus = "已跳过 (--skip-publish)";
  }

  const briefPath = writeBrief(ctx, stepResults, etlSummary, publishStatus);
  console.log(`\n[DONE] 简报已生成: ${briefPath}`);
}

main().catch((err) => {
  console.error("[RUN][FATAL]", err.message);
  process.exit(1);
});
