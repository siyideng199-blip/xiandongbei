#!/usr/bin/env node
/**
 * 鲜东北在线看板 — 统一数据同步与发布脚本
 *
 * 支持两种数据源模式：
 *   1. 本地模式（默认，直接读取你电脑 WorkBuddy 自动更新的本地文件夹）：
 *      node scripts/sync_data.js --local "D:\软件\workbuddy\WorkBuddy工作文件\2026-11-06-21-01-47（数据看板）\品牌经营日看板"
 *      （自动在 web/dist、dist、根目录中定位 data.js / profit.js / promo_share.js / products.js / insights.js / subsidy.js / ops.js）
 *
 *   2. 线上拉取模式（用于 GitHub Actions 云端自动定时更新）：
 *      node scripts/sync_data.js --from-url
 *
 * 可选参数：
 *   --out-html index.html   同时将压缩后的最新数据内嵌进 index.html（离线打开也最新）
 *   --push                  更新完 data/latest.json 与 index.html 后自动 git commit + git push 发布上线
 */
const fs = require("fs");
const path = require("path");
const vm = require("vm");
const { execFileSync, execSync } = require("child_process");

const ROOT = path.resolve(__dirname, "..");
const DATA_DIR = path.join(ROOT, "data");
const RAW_DIR = path.join(ROOT, "raw_cache");

const DEFAULT_LOCAL_DIR =
  process.env.XDB_LOCAL_DIR ||
  "D:\\软件\\workbuddy\\WorkBuddy工作文件\\2026-11-06-21-01-47（数据看板）\\品牌经营日看板";
const BASE_URL = process.env.XDB_URL || "https://xiandongbei-dashboard.app.workbuddy.host";
const SHARECODE = process.env.XDB_SHARECODE || "AQEVVZTJV7";

const RAW_FILES = [
  "data.js",
  "profit.js",
  "promo_share.js",
  "products.js",
  "insights.js",
  "subsidy.js",
  "ops.js",
];

const C = {
  gmv: 3, net: 4, comm: 5, sub: 6, orders: 7, refund: 8,
  exposure: 9, visits: 10, newc: 11, repc: 12,
  repeat_rate: 13, mt_score: 14, tb_score: 15, paid: 16,
  food_safety_rate: 32,
};

const normCity = (c) => String(c || "未标注").trim().replace(/市$/, "") || "未标注";
const normSku = (s) => String(s || "").replace(/^\?+/, "").replace(/〖/g, "【").replace(/〗/g, "】").trim();
const r2 = (n) => (n == null || !isFinite(n) ? null : Math.round(n * 100) / 100);
const r4 = (n) => (n == null || !isFinite(n) ? null : Math.round(n * 10000) / 10000);

function findLocalDistDir(baseDir) {
  const candidates = [
    path.join(baseDir, "web", "dist"),
    path.join(baseDir, "dist"),
    path.join(baseDir, "web"),
    baseDir,
  ];
  for (const dir of candidates) {
    if (fs.existsSync(path.join(dir, "data.js"))) return dir;
  }
  // 递归最多 2 层找 data.js
  if (fs.existsSync(baseDir)) {
    for (const entry of fs.readdirSync(baseDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const p1 = path.join(baseDir, entry.name);
      if (fs.existsSync(path.join(p1, "data.js"))) return p1;
      for (const sub of fs.readdirSync(p1, { withFileTypes: true })) {
        if (!sub.isDirectory()) continue;
        const p2 = path.join(p1, sub.name);
        if (fs.existsSync(path.join(p2, "data.js"))) return p2;
      }
    }
  }
  throw new Error(
    `在本地目录未找到 data.js：${baseDir}\n请确认路径指向 WorkBuddy 看板目录（如 ...\\品牌经营日看板 或 ...\\web\\dist）`
  );
}

function fetchFromUrl() {
  fs.mkdirSync(RAW_DIR, { recursive: true });
  const cookieFile = path.join(RAW_DIR, ".cookies.txt");
  console.log(`[SYNC] 正在从线上拉取最新资源: ${BASE_URL}`);
  execFileSync("curl", [
    "-sS", "-m", "25", "-c", cookieFile, "-o", path.join(RAW_DIR, "index.html"),
    `${BASE_URL}/?sharecode=${encodeURIComponent(SHARECODE)}`,
  ]);
  const html = fs.readFileSync(path.join(RAW_DIR, "index.html"), "utf8");
  const m = html.match(/\?v=(\d{10,})/);
  const ver = m ? m[1] : String(Date.now());
  for (const f of RAW_FILES) {
    execFileSync("curl", [
      "-sS", "-m", "60", "-b", cookieFile, "-o", path.join(RAW_DIR, f),
      `${BASE_URL}/${f}?v=${ver}`,
    ]);
  }
  console.log(`[SYNC] 拉取完成 v=${ver}`);
  return { dir: RAW_DIR, ver, sourceLabel: "WorkBuddy 云端自动同步" };
}

function loadRawDir(dir, ver, sourceLabel) {
  const ctx = { window: {} };
  ctx.window = ctx;
  vm.createContext(ctx);
  let loaded = 0;
  for (const f of RAW_FILES) {
    const p = path.join(dir, f);
    if (fs.existsSync(p)) {
      vm.runInContext(fs.readFileSync(p, "utf8"), ctx, { filename: f });
      loaded++;
    }
  }
  if (!ctx.__DASHBOARD_DATA__) throw new Error(`未能从 ${dir} 解析出 __DASHBOARD_DATA__`);
  console.log(`[SYNC] 已加载 ${loaded}/${RAW_FILES.length} 个数据模块（来源：${dir}）`);
  return { ctx, ver, sourceLabel };
}

function buildCompact(ctx, ver, sourceLabel) {
  const D = ctx.__DASHBOARD_DATA__;
  const DATES = D.dim.dates;
  const PLATS = D.meta.platforms;
  const RAW_CITY_SET = new Set(D.dim.stores.map((s) => s[2] || "未标注"));
  const STORES = D.dim.stores.map((s, si) => ({
    i: si,
    name: s[0],
    owner: s[1] && s[1] !== "0" ? s[1] : "",
    city: normCity(s[2]),
    district: s[3] || "",
  }));
  const NORM_CITY_SET = new Set(STORES.map((s) => s.city));

  const rows = [];
  const dayTotals = new Map();
  let jdNullRows = 0, jdTotalRows = 0;

  for (const r of D.rows) {
    const di = r[0], si = r[1], pi = r[2], platName = PLATS[pi];
    const net = r[C.net] != null ? r2(r[C.net] / 100) : 0;
    const gmv = r[C.gmv] != null ? r2(r[C.gmv] / 100) : 0;
    const paid = r[C.paid] != null ? r2(r[C.paid] / 100) : 0;
    const ord = r[C.orders] || 0;
    const ref = r[C.refund] != null ? r[C.refund] : null;
    const exp = r[C.exposure] || 0;
    const vis = r[C.visits] || 0;
    const newc = r[C.newc] || 0;
    const repc = r[C.repc] || 0;
    const repRate = r[C.repeat_rate] != null ? r4(r[C.repeat_rate]) : null;
    const score =
      platName === "美团外卖" ? (r[C.mt_score] != null ? r2(r[C.mt_score]) : null)
      : platName === "淘宝闪购" ? (r[C.tb_score] != null ? r2(r[C.tb_score]) : null)
      : null;

    if (platName === "京东外卖") {
      jdTotalRows++;
      if (ref === null) jdNullRows++;
    }
    rows.push([di, si, pi, net, gmv, paid, ord, ref, exp, vis, newc, repc, repRate, score]);
    dayTotals.set(di, (dayTotals.get(di) || 0) + net);
  }

  const sortedNets = [...dayTotals.values()].filter((v) => v > 0).sort((a, b) => a - b);
  const medDay = sortedNets[Math.floor(sortedNets.length / 2)] || 0;
  const spikeDays = [];
  for (const [di, v] of dayTotals.entries()) {
    if (medDay > 0 && v >= medDay * 2.5) {
      spikeDays.push({ di, date: DATES[di], net: r2(v), ratio: r2(v / medDay) });
    }
  }

  const PD = ctx.__PRODUCT_DATA__ || ctx.__PRODUCTS_DATA__;
  let products = { mt_dates: [], mt_missing_dates: [], channel_daily: [], hot_skus: [], hot_recent7: [], mapped: 0, unmapped: 0 };
  if (PD && PD.platforms && PD.platforms["美团外卖"]) {
    const mt = PD.platforms["美团外卖"];
    const fdates = Object.keys(mt.facts || {}).filter((k) => /^\d{4}-\d{2}-\d{2}$/.test(k)).sort();
    const fset = new Set(fdates);
    const missing = DATES.filter((d) => !fset.has(d));
    const chDaily = [], skuMap = new Map(), skuRecent7 = new Map();
    const recent7Start = DATES[Math.max(0, DATES.length - 7)];
    for (const dk of fdates) {
      const ch = { "常规": [0, 0], "神抢手": [0, 0], "拼好饭": [0, 0], "其他": [0, 0] };
      for (const f of mt.facts[dk]) {
        if (f[5] === 0) continue;
        const cn = f[1] >= 0 ? (mt.dict.channels[f[1]] || "其他") : "其他";
        const bucket = ch[cn] || ch["其他"];
        const q = +f[3] || 0, a = +f[4] || 0;
        bucket[0] += q; bucket[1] += a;
        if (f[5] === 2) {
          const nm = normSku(mt.dict.names[f[0]]);
          const s = skuMap.get(nm) || { name: nm, qty: 0, amt: 0 };
          s.qty += q; s.amt += a; skuMap.set(nm, s);
          if (dk >= recent7Start) {
            const sr = skuRecent7.get(nm) || { name: nm, qty: 0, amt: 0 };
            sr.qty += q; sr.amt += a; skuRecent7.set(nm, sr);
          }
        }
      }
      chDaily.push([dk, r2(ch["常规"][1]), Math.round(ch["常规"][0]), r2(ch["神抢手"][1]), Math.round(ch["神抢手"][0]), r2(ch["拼好饭"][1]), Math.round(ch["拼好饭"][0])]);
    }
    products = {
      mt_dates: fdates,
      mt_missing_dates: missing,
      channel_daily: chDaily,
      hot_skus: [...skuMap.values()].sort((a, b) => b.amt - a.amt).slice(0, 25).map((s) => ({ name: s.name, qty: Math.round(s.qty), amt: r2(s.amt), unitPrice: s.qty > 0 ? r2(s.amt / s.qty) : 0 })),
      hot_recent7: [...skuRecent7.values()].sort((a, b) => b.amt - a.amt).slice(0, 15).map((s) => ({ name: s.name, qty: Math.round(s.qty), amt: r2(s.amt), unitPrice: s.qty > 0 ? r2(s.amt / s.qty) : 0 })),
      mapped: mt.store_mapped || 0,
      unmapped: mt.store_unmapped || 0,
    };
  }

  const PS = ctx.__PROMO_SHARE__;
  let promo = { available: false, daily: [], stores: [], raw_store_entries: 0, dedup_stores: 0, raw_id_count: 0 };
  if (PS && PS.cube) {
    const psPlats = PS.meta.plats || [];
    const nameMap = {}, dedupSet = new Set();
    let rawIdCount = 0;
    for (const s of (PS.stores || [])) {
      const rn = String(s.name || s.id || "").trim();
      const isRaw = /^\d+$/.test(rn);
      if (isRaw) rawIdCount++;
      nameMap[s.id] = isRaw ? `未映射门店 (${rn})` : rn;
      dedupSet.add(nameMap[s.id]);
    }
    const dayMap = new Map(), stMap = new Map();
    for (const r of PS.cube) {
      const p = psPlats[r[2]];
      if (p !== "美团外卖" && p !== "淘宝闪购") continue;
      const d = r[0], sid = r[1], spend = +r[3] || 0, net = +r[4] || 0, ord = +r[5] || 0;
      const dm = dayMap.get(d) || { date: d, mtS: 0, mtN: 0, tbS: 0, tbN: 0 };
      if (p === "美团外卖") { dm.mtS += spend; dm.mtN += net; } else { dm.tbS += spend; dm.tbN += net; }
      dayMap.set(d, dm);
      const sname = nameMap[sid] || sid;
      const sm = stMap.get(sname) || { name: sname, spend: 0, net: 0, ord: 0 };
      sm.spend += spend; sm.net += net; sm.ord += ord; stMap.set(sname, sm);
    }
    promo = {
      available: true,
      jd_available: false,
      raw_store_entries: (PS.stores || []).length,
      dedup_stores: dedupSet.size,
      raw_id_count: rawIdCount,
      daily: [...dayMap.values()].sort((a, b) => a.date.localeCompare(b.date)).map((x) => [x.date, r2(x.mtS), r2(x.mtN), r2(x.tbS), r2(x.tbN)]),
      stores: [...stMap.values()].map((x) => ({ name: x.name, spend: r2(x.spend), net: r2(x.net), ord: x.ord, ratio: x.net > 0 ? r4(x.spend / x.net) : null })).sort((a, b) => b.spend - a.spend),
    };
  }

  const PR = ctx.__PROFIT_DATA__;
  const PL = ctx.__PULSE__;
  let profit = { months: [], plat_summary: [], econ_summary: null, econ_stores: [], subsidy: null };
  if (PR) {
    profit.months = (PR.months || []).map((m) => ({
      key: m.key, label: m.label, days: m.days, stores: m.stores,
      rev: r2(m.rev), cogs: r2(m.cogs), gross: r2(m.gross), gm: r2(m.gm),
      promo: r2(m.promo), fixed: r2(m.fixed), net: r2(m.net),
      rev_uncovered: r2(m.rev_uncovered || 0),
      uncovered_pct: m.rev > 0 ? r4((m.rev_uncovered || 0) / m.rev) : 0,
    }));
    profit.plat_summary = (PR.plat_summary || []).map((p) => ({
      plat: p.plat, rev: r2(p.rev), covered_rev: r2(p.covered_rev), uncovered_rev: r2(p.uncovered_rev),
      cogs: r2(p.cogs), gross: r2(p.gross), gm: r2(p.gm), cost_days: p.cost_days, rev_days: p.rev_days,
    }));
  }
  if (PL && PL.facts) {
    if (PL.facts.econ) {
      const pStores = (PL.dict && PL.dict.stores) || [];
      profit.econ_window = (PL.meta && PL.meta.window) || null;
      profit.econ_summary = PL.facts.econ.summary;
      profit.econ_stores = (PL.facts.econ.rows || []).map((r) => {
        const fixed = r2(r[5] || 0);
        return {
          name: pStores[r[0]] || `店#${r[0]}`,
          rev: r2(r[1]), ord: r[2], gross: r2(r[3]), promo: r2(r[4]),
          fixed, net: r2(r[6]), unitNet: r2(r[7]), quad: r[11], fixedSuspicious: fixed <= 5000,
        };
      });
    }
    if (PL.facts.subsidy) profit.subsidy = { merShare: PL.facts.subsidy.merShare, corr: PL.facts.subsidy.corr };
  }

  return {
    meta: {
      schema: "xdb-online-v3",
      version: ver,
      updated_at: D.meta.updated_at,
      date_min: DATES[0],
      date_max: DATES[DATES.length - 1],
      days: DATES.length,
      platforms: PLATS,
      stores_count: STORES.length,
      cities_count: NORM_CITY_SET.size,
      rows_count: rows.length,
      spike_days: spikeDays,
      source_label: sourceLabel,
    },
    dates: DATES,
    stores: STORES,
    rows,
    products,
    promo,
    profit,
    quality: {
      built_at: new Date().toISOString().replace("T", " ").slice(0, 19) + " UTC",
      raw_city_count: RAW_CITY_SET.size,
      normalized_city_count: NORM_CITY_SET.size,
      jd_refund_missing_rows: jdNullRows,
      jd_total_rows: jdTotalRows,
      mt_product_missing_days: products.mt_missing_dates.length,
      mt_product_missing_dates: products.mt_missing_dates,
      promo_raw_entries: promo.raw_store_entries,
      promo_dedup_stores: promo.dedup_stores,
      promo_unmapped_ids: promo.raw_id_count,
      fixed_suspicious_stores: profit.econ_stores.filter((s) => s.fixedSuspicious).length,
      spike_days: spikeDays,
    },
  };
}

function main() {
  const args = process.argv.slice(2);
  const fromUrl = args.includes("--from-url");
  const doPush = args.includes("--push");
  const localIdx = args.indexOf("--local");
  const outHtmlIdx = args.indexOf("--out-html");
  const outHtml = outHtmlIdx >= 0 ? path.resolve(ROOT, args[outHtmlIdx + 1]) : path.join(ROOT, "index.html");

  let loaded;
  if (fromUrl) {
    const res = fetchFromUrl();
    loaded = loadRawDir(res.dir, res.ver, res.sourceLabel);
  } else {
    const baseDir = localIdx >= 0 ? args[localIdx + 1] : DEFAULT_LOCAL_DIR;
    const distDir = findLocalDistDir(baseDir);
    const stat = fs.statSync(path.join(distDir, "data.js"));
    const ver = stat.mtime.toISOString().replace(/[-:T.Z]/g, "").slice(0, 14);
    loaded = loadRawDir(distDir, ver, "本机 WorkBuddy 目录同步");
  }

  const payload = buildCompact(loaded.ctx, loaded.ver, loaded.sourceLabel);
  fs.mkdirSync(DATA_DIR, { recursive: true });
  const outJson = path.join(DATA_DIR, "latest.json");
  const jsonText = JSON.stringify(payload);
  fs.writeFileSync(outJson, jsonText, "utf8");
  console.log(`[OK] 写入 ${outJson} (${(Buffer.byteLength(jsonText, "utf8") / 1024).toFixed(1)} KB) | ${payload.meta.date_min} ~ ${payload.meta.date_max} (${payload.meta.days}天, ${payload.meta.stores_count}店)`);

  if (outHtml && fs.existsSync(outHtml)) {
    const html = fs.readFileSync(outHtml, "utf8");
    const marker = /<!--DATA_START-->[\s\S]*?<!--DATA_END-->/;
    if (marker.test(html)) {
      const next = html.replace(
        marker,
        `<!--DATA_START--><script id="xdb-data" type="application/json">${jsonText.replace(/<\//g, "<\\/")}</script><!--DATA_END-->`
      );
      fs.writeFileSync(outHtml, next, "utf8");
      console.log(`[OK] 已同步更新内嵌数据: ${outHtml}`);
    }
  }

  if (doPush) {
    console.log("[GIT] 正在提交并推送到线上仓库...");
    execSync("git add data/latest.json index.html", { cwd: ROOT, stdio: "inherit" });
    try {
      execSync(`git commit -m "data: sync ${payload.meta.date_max} (${payload.meta.version})"`, { cwd: ROOT, stdio: "inherit" });
      execSync("git push", { cwd: ROOT, stdio: "inherit" });
      console.log("[GIT] 推送完成，线上看板约 30~60 秒后生效！");
    } catch (e) {
      console.log("[GIT] 数据无变化或推送跳过：", e.message);
    }
  }
}

main();
