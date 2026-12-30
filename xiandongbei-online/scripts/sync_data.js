#!/usr/bin/env node
/**
 * 鲜东北多平台经营分析看板 V4 — 深度整合 ETL 与同步引擎
 *
 * 向下完全兼容现有 GitHub Actions 工作流命令：
 *   node xiandongbei-online/scripts/sync_data.js --from-url --out-html index.html
 *   node scripts/sync_data.js --local "D:\...\品牌经营日看板" --out-html index.html --push
 *
 * V4 深度整合数据层（由 ~40MB 原始多文件压缩至 ~560KB 单个 latest.json）：
 *   1. 日度×门店×平台原子行（含城市去「市」、京东无退单保留 null、客单/转化/复购/评分）
 *   2. 18 项口碑与食安体验指标（美团 10 项 + 淘宝 8 项，按日×平台聚合支持任意周期动态重算）
 *   3. 新客 vs 老客流量漏斗 + 佣金/补贴全链路资金流（按日×平台）
 *   4. 8 大细分子渠道单位经济 + 低毛利渠道迁移上界（主站/拼好饭/神抢手/超抢手/爆品团/包销）
 *   5. 补贴效率深度剖析（商家承担 vs 平台补贴 + 近 30 天补贴率/单量共变序列）
 *   6. 49 店单位经济 & 盈亏平衡单量 + 门店漏斗断点诊断
 *   7. 节律调整环比（剥离周末偏差）+ 未来节假日/饺子节点 + 14 城未来 7 天雨雪天气前瞻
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
  "cross_channel.js",
  "realtime_data.js",
  "targets.js",
];

const ORDER_FILES = [
  "meituan_orders.js",
  "taobao_orders.js",
  "jd_orders.js",
];

// data.js 40 列偏移
const C = {
  gmv: 3, net: 4, comm: 5, sub: 6, orders: 7, refund: 8,
  exposure: 9, visits: 10, newc: 11, repc: 12,
  repeat_rate: 13, mt_score: 14, tb_score: 15, paid: 16,
  exp_new: 17, vis_new: 18, exp_old: 19, vis_old: 20, exp_cnt: 21, vis_cnt: 22,
  product_quality_score: 23, service_exp_score: 24, product_satisfaction: 25, package_satisfaction: 26,
  repeat_rate_score: 27, msg_reply_rate_score: 28, service_neg_feedback_score: 29, food_safety_neg_feedback_score: 30,
  msg_reply_rate: 31, food_safety_neg_feedback_rate: 32,
  tb_satisfaction_score: 33, tb_taste_score: 34, tb_package_score: 35,
  tb_good_rate_30: 36, tb_bad_rate_30: 37, tb_quality_rate_30: 38, tb_bad_reply_rate_30: 39,
};

const SCORE_KEYS = [
  "meituan_exp_score", "product_quality_score", "service_exp_score",
  "product_satisfaction", "package_satisfaction", "msg_reply_rate",
  "service_neg_feedback_score", "food_safety_neg_feedback_score", "food_safety_neg_feedback_rate",
  "taobao_shop_score", "tb_satisfaction_score", "tb_taste_score", "tb_package_score",
  "tb_good_rate_30", "tb_bad_rate_30", "tb_quality_rate_30", "tb_bad_reply_rate_30",
];
const SCORE_COL = {
  meituan_exp_score: C.mt_score,
  product_quality_score: C.product_quality_score,
  service_exp_score: C.service_exp_score,
  product_satisfaction: C.product_satisfaction,
  package_satisfaction: C.package_satisfaction,
  msg_reply_rate: C.msg_reply_rate,
  service_neg_feedback_score: C.service_neg_feedback_score,
  food_safety_neg_feedback_score: C.food_safety_neg_feedback_score,
  food_safety_neg_feedback_rate: C.food_safety_neg_feedback_rate,
  taobao_shop_score: C.tb_score,
  tb_satisfaction_score: C.tb_satisfaction_score,
  tb_taste_score: C.tb_taste_score,
  tb_package_score: C.tb_package_score,
  tb_good_rate_30: C.tb_good_rate_30,
  tb_bad_rate_30: C.tb_bad_rate_30,
  tb_quality_rate_30: C.tb_quality_rate_30,
  tb_bad_reply_rate_30: C.tb_bad_reply_rate_30,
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
  throw new Error(`未在 ${baseDir} 找到 data.js`);
}

function fetchFromUrl(includeOrders = true) {
  fs.mkdirSync(RAW_DIR, { recursive: true });
  const cookieFile = path.join(RAW_DIR, ".cookies.txt");
  console.log(`[SYNC-V4] 正在拉取线上资源: ${BASE_URL}`);
  const u = new URL(BASE_URL);
  const host = u.hostname;
  const port = u.port || (u.protocol === "https:" ? "443" : "80");
  let ips = [];
  try {
    const out = execFileSync(
      process.execPath,
      ["-e", "require('dns').resolve4(process.argv[1],(e,a)=>console.log((a||[]).join('\\n')))", host],
      { encoding: "utf8", timeout: 8000 }
    );
    ips = out.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
  } catch (_) {}
  const candidates = [...new Set(ips)].map((ip) => ({
    label: ip,
    args: ["--resolve", `${host}:${port}:${ip}`],
  }));
  candidates.push({ label: "default-dns", args: [] });

  const indexUrl = `${BASE_URL}/?sharecode=${encodeURIComponent(SHARECODE)}`;
  const indexPath = path.join(RAW_DIR, "index.html");
  let activeResolveArgs = null;
  let lastErr = null;
  const curlBin = process.platform === "win32" ? "curl.exe" : "curl";
  for (const cand of candidates) {
    try {
      execFileSync(curlBin, [
        "-fsS", "-m", "15", ...cand.args, "-c", cookieFile, "-o", indexPath, indexUrl,
      ]);
      activeResolveArgs = cand.args;
      console.log(`[SYNC-V4] 已连通节点: ${cand.label}`);
      break;
    } catch (e) {
      lastErr = e;
      console.warn(`[SYNC-V4] 节点 ${cand.label} 连接失败，尝试下一节点...`);
    }
  }
  if (!activeResolveArgs) throw lastErr || new Error(`无法连接 ${BASE_URL}`);

  const html = fs.readFileSync(indexPath, "utf8");
  const m = html.match(/\?v=(\d{10,})/);
  const ver = m ? m[1] : String(Date.now());
  for (const f of RAW_FILES) {
    try {
      execFileSync(curlBin, [
        "-fsS", "-m", "60", "--retry", "2", "--retry-delay", "2",
        ...activeResolveArgs, "-b", cookieFile, "-o", path.join(RAW_DIR, f),
        `${BASE_URL}/${f}?v=${ver}`,
      ]);
    } catch (e) {
      if (f === "data.js") throw e;
      console.warn(`[SYNC-V4] 可选模块 ${f} 拉取失败，已跳过:`, e.message);
    }
  }
  if (includeOrders) {
    for (const f of ORDER_FILES) {
      try {
        execFileSync(curlBin, [
          "-fsS", "-m", "120", "--retry", "2", "--retry-delay", "2",
          ...activeResolveArgs, "-b", cookieFile, "-o", path.join(RAW_DIR, f),
          `${BASE_URL}/${f}?v=${ver}`,
        ]);
      } catch (e) {
        console.warn(`[SYNC-V4] 订单模块 ${f} 拉取失败，已跳过:`, e.message);
      }
    }
  }
  console.log(`[SYNC-V4] 拉取完成 v=${ver}${includeOrders ? "（含订单级 JS）" : ""}`);
  return { dir: RAW_DIR, ver, sourceLabel: "WorkBuddy 线上主站同步" };
}

function loadRawDir(dir, ver, sourceLabel) {
  const ctx = { window: {} };
  ctx.window = ctx;
  vm.createContext(ctx);
  let loaded = 0;
  for (const f of RAW_FILES) {
    const p = path.join(dir, f);
    if (fs.existsSync(p) && fs.statSync(p).size > 20) {
      try {
        vm.runInContext(fs.readFileSync(p, "utf8"), ctx, { filename: f });
        loaded++;
      } catch (e) {
        console.warn(`[SYNC-V4] 解析 ${f} 跳过:`, e.message);
      }
    }
  }
  if (!ctx.__DASHBOARD_DATA__) throw new Error(`未能从 ${dir} 解析出 __DASHBOARD_DATA__`);
  console.log(`[SYNC-V4] 已加载 ${loaded}/${RAW_FILES.length} 个数据模块（来源：${dir}）`);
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
    owner: s[1] && s[1] !== "0" ? String(s[1]).trim() : "未分配",
    city: normCity(s[2]),
    district: s[3] || "",
  }));
  const NORM_CITY_SET = new Set(STORES.map((s) => s.city));

  const rows = [];
  const dayTotals = new Map();
  let jdNullRows = 0, jdTotalRows = 0;

  // 日×平台扩展统计（佣金、补贴、新老客曝光/进店、17 项口碑食安指标）
  const dpExtMap = new Map();
  // 每店食品安全负反馈率与评分摘要（用于门店 360 体检）
  const storeExpMap = new Map();
  // 每店生命周期（新店跟进：首单日、开业天数、活跃天数、已上线平台、近7天活跃平台）
  const r7Start = Math.max(0, DATES.length - 7);
  const lcMap = STORES.map(() => ({
    first_di: null, last_di: null, activeSet: new Set(),
    platsLive: new Set(), r7Plats: new Set(),
  }));

  for (const r of D.rows) {
    const di = r[0], si = r[1], pi = r[2], platName = PLATS[pi];
    const net = r[C.net] != null ? r2(r[C.net] / 100) : 0;
    const gmv = r[C.gmv] != null ? r2(r[C.gmv] / 100) : 0;
    const paid = r[C.paid] != null ? r2(r[C.paid] / 100) : 0;
    const comm = r[C.comm] != null ? r2(r[C.comm] / 100) : 0;
    const sub = r[C.sub] != null ? r2(r[C.sub] / 100) : 0;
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

    if ((ord > 0 || net > 0) && lcMap[si]) {
      const lc = lcMap[si];
      if (lc.first_di === null || di < lc.first_di) lc.first_di = di;
      if (lc.last_di === null || di > lc.last_di) lc.last_di = di;
      lc.activeSet.add(di);
      lc.platsLive.add(pi);
      if (di >= r7Start) lc.r7Plats.add(pi);
    }

    // 扩展聚合：日 × 平台
    const key = di * 10 + pi;
    let ex = dpExtMap.get(key);
    if (!ex) {
      ex = {
        di, pi, comm: 0, sub: 0, expNew: 0, visNew: 0, expOld: 0, visOld: 0, newc: 0, repc: 0,
        scSum: new Array(SCORE_KEYS.length).fill(0),
        scN: new Array(SCORE_KEYS.length).fill(0),
      };
      dpExtMap.set(key, ex);
    }
    ex.comm += comm;
    ex.sub += sub;
    ex.expNew += r[C.exp_new] || 0;
    ex.visNew += r[C.vis_new] || 0;
    ex.expOld += r[C.exp_old] || 0;
    ex.visOld += r[C.vis_old] || 0;
    ex.newc += newc;
    ex.repc += repc;
    for (let k = 0; k < SCORE_KEYS.length; k++) {
      const v = r[SCORE_COL[SCORE_KEYS[k]]];
      if (v != null && isFinite(v)) { ex.scSum[k] += v; ex.scN[k]++; }
    }

    // 近 14 天单店食安与口碑跟踪
    if (di >= Math.max(0, DATES.length - 14)) {
      let se = storeExpMap.get(si);
      if (!se) { se = { fsSum: 0, fsN: 0, mtSum: 0, mtN: 0, tbSum: 0, tbN: 0, badSum: 0, badN: 0 }; storeExpMap.set(si, se); }
      if (r[C.food_safety_neg_feedback_rate] != null) { se.fsSum += r[C.food_safety_neg_feedback_rate]; se.fsN++; }
      if (r[C.mt_score] != null) { se.mtSum += r[C.mt_score]; se.mtN++; }
      if (r[C.tb_score] != null) { se.tbSum += r[C.tb_score]; se.tbN++; }
      if (r[C.tb_bad_rate_30] != null) { se.badSum += r[C.tb_bad_rate_30]; se.badN++; }
    }
  }

  // 计算每店首周日均实收并回填 STORES 生命周期字段
  const f7Net = new Array(STORES.length).fill(0);
  const f7Days = STORES.map(() => new Set());
  for (const r of rows) {
    const di = r[0], si = r[1], net = r[3] || 0, ord = r[6] || 0;
    const lc = lcMap[si];
    if (!lc || lc.first_di === null) continue;
    if (di >= lc.first_di && di <= lc.first_di + 6 && (ord > 0 || net > 0)) {
      f7Net[si] += net;
      f7Days[si].add(di);
    }
  }
  STORES.forEach((st, si) => {
    const lc = lcMap[si];
    st.first_date = lc.first_di !== null ? DATES[lc.first_di] : null;
    st.last_date = lc.last_di !== null ? DATES[lc.last_di] : null;
    st.age_days = lc.first_di !== null ? DATES.length - lc.first_di : 0;
    st.active_days = lc.activeSet.size;
    st.plats_live = [...lc.platsLive].sort((a, b) => a - b);
    st.recent7_plats = [...lc.r7Plats].sort((a, b) => a - b);
    st.first7_avg = f7Days[si].size > 0 ? r2(f7Net[si] / f7Days[si].size) : null;
  });

  // 紧凑数组：[di, pi, comm, sub, expNew, visNew, expOld, visOld, newc, repc, [avgOrNull...17], [cnt...17]]
  // 为减小体积，只存 sum 和 n 的稀疏对象，或只存有值的日×平台
  const daily_ext = [...dpExtMap.values()]
    .sort((a, b) => a.di - b.di || a.pi - b.pi)
    .map((e) => {
      const sc = {};
      for (let k = 0; k < SCORE_KEYS.length; k++) {
        if (e.scN[k] > 0) sc[k] = [r4(e.scSum[k]), e.scN[k]];
      }
      return [e.di, e.pi, r2(e.comm), r2(e.sub), e.expNew, e.visNew, e.expOld, e.visOld, e.newc, e.repc, sc];
    });

  const store_exp = {};
  for (const [si, se] of storeExpMap.entries()) {
    store_exp[si] = {
      fsRate: se.fsN ? r4(se.fsSum / se.fsN) : null,
      mtScore: se.mtN ? r2(se.mtSum / se.mtN) : null,
      tbScore: se.tbN ? r2(se.tbSum / se.tbN) : null,
      tbBadRate: se.badN ? r4(se.badSum / se.badN) : null,
    };
  }

  // 自动识别异常峰值日（≥ 中位数 2.5x）
  const sortedNets = [...dayTotals.values()].filter((v) => v > 0).sort((a, b) => a - b);
  const medDay = sortedNets[Math.floor(sortedNets.length / 2)] || 0;
  const spikeDays = [];
  for (const [di, v] of dayTotals.entries()) {
    if (medDay > 0 && v >= medDay * 2.5) {
      spikeDays.push({ di, date: DATES[di], net: r2(v), ratio: r2(v / medDay) });
    }
  }

  // 三平台商品与美团渠道明细（V5 扩展：by_plat + hot_all）
  const PD = ctx.__PRODUCT_DATA__ || ctx.__PRODUCTS_DATA__;
  let products = {
    mt_dates: [], mt_missing_dates: [], channel_daily: [], hot_skus: [], hot_recent7: [],
    mapped: 0, unmapped: 0, by_plat: {}, hot_all: [],
  };
  if (PD && PD.platforms) {
    const platKeyMap = { "美团外卖": "mt", "淘宝闪购": "tb", "京东外卖": "jd" };
    const allSkuMap = new Map();
    const byPlat = {};

    for (const pName of ["美团外卖", "淘宝闪购", "京东外卖"]) {
      const pObj = PD.platforms[pName];
      if (!pObj || !pObj.facts || !pObj.dict) continue;
      const pk = platKeyMap[pName];
      const fdates = Object.keys(pObj.facts).filter((k) => /^\d{4}-\d{2}-\d{2}$/.test(k)).sort();
      const skuMap = new Map();
      let totalQty = 0, totalAmt = 0;

      for (const dk of fdates) {
        for (const f of pObj.facts[dk]) {
          if (f[5] !== 2) continue; // 仅正餐 SKU（剔除 0=引流赠品、1=配料）
          const q = +f[3] || 0, a = +f[4] || 0;
          totalQty += q; totalAmt += a;
          const nm = normSku(pObj.dict.names[f[0]]);
          if (!nm) continue;
          const stName = pObj.dict.stores && f[2] >= 0 ? pObj.dict.stores[f[2]] : "";

          const s = skuMap.get(nm) || { name: nm, qty: 0, amt: 0, stores: new Set() };
          s.qty += q; s.amt += a;
          if (stName) s.stores.add(stName);
          skuMap.set(nm, s);

          const g = allSkuMap.get(nm) || {
            name: nm, qty: 0, amt: 0, stores: new Set(),
            plats: { mt: 0, tb: 0, jd: 0 },
          };
          g.qty += q; g.amt += a; g.plats[pk] += a;
          if (stName) g.stores.add(`${pk}:${stName}`);
          allSkuMap.set(nm, g);
        }
      }

      byPlat[pName] = {
        dates_count: fdates.length,
        date_min: fdates[0] || "",
        date_max: fdates[fdates.length - 1] || "",
        total_qty: Math.round(totalQty),
        total_amt: r2(totalAmt),
        hot20: [...skuMap.values()].sort((a, b) => b.amt - a.amt).slice(0, 20).map((s) => ({
          name: s.name, qty: Math.round(s.qty), amt: r2(s.amt),
          unitPrice: s.qty > 0 ? r2(s.amt / s.qty) : 0, stores: s.stores.size,
        })),
      };
    }

    const hotAll = [...allSkuMap.values()].sort((a, b) => b.amt - a.amt).slice(0, 25).map((g) => ({
      name: g.name, qty: Math.round(g.qty), amt: r2(g.amt),
      unitPrice: g.qty > 0 ? r2(g.amt / g.qty) : 0,
      stores: g.stores.size,
      plats: { mt: r2(g.plats.mt), tb: r2(g.plats.tb), jd: r2(g.plats.jd) },
    }));

    // 保留美团渠道日度与近 7 天爆品（兼容 V4）
    const mt = PD.platforms["美团外卖"];
    if (mt && mt.facts) {
      const fdates = Object.keys(mt.facts).filter((k) => /^\d{4}-\d{2}-\d{2}$/.test(k)).sort();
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
            const s = skuMap.get(nm) || { name: nm, qty: 0, amt: 0, stores: new Set() };
            s.qty += q; s.amt += a;
            const stName = mt.dict.stores[f[2]];
            if (stName) s.stores.add(stName);
            skuMap.set(nm, s);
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
        hot_skus: [...skuMap.values()].sort((a, b) => b.amt - a.amt).slice(0, 25).map((s) => ({
          name: s.name, qty: Math.round(s.qty), amt: r2(s.amt),
          unitPrice: s.qty > 0 ? r2(s.amt / s.qty) : 0, stores: s.stores.size,
        })),
        hot_recent7: [...skuRecent7.values()].sort((a, b) => b.amt - a.amt).slice(0, 15).map((s) => ({
          name: s.name, qty: Math.round(s.qty), amt: r2(s.amt), unitPrice: s.qty > 0 ? r2(s.amt / s.qty) : 0,
        })),
        mapped: mt.store_mapped || 0,
        unmapped: mt.store_unmapped || 0,
        by_plat: byPlat,
        hot_all: hotAll,
      };
    } else {
      products.by_plat = byPlat;
      products.hot_all = hotAll;
    }
  }

  // 推广占比（合并跨平台重复门店 ID，已纳入美团 / 淘宝 / 京东三平台）
  const PS = ctx.__PROMO_SHARE__;
  let promo = {
    available: false, jd_available: false, daily: [], stores: [],
    totals: { mtS: 0, mtN: 0, tbS: 0, tbN: 0, jdS: 0, jdN: 0, spend: 0, net: 0, ratio: null },
    raw_store_entries: 0, dedup_stores: 0, raw_id_count: 0,
  };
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
    let totMtS = 0, totMtN = 0, totTbS = 0, totTbN = 0, totJdS = 0, totJdN = 0;
    for (const r of PS.cube) {
      const p = psPlats[r[2]];
      if (p !== "美团外卖" && p !== "淘宝闪购" && p !== "京东外卖") continue;
      const d = r[0], sid = r[1], spend = +r[3] || 0, net = +r[4] || 0, ord = +r[5] || 0;
      const dm = dayMap.get(d) || { date: d, mtS: 0, mtN: 0, tbS: 0, tbN: 0, jdS: 0, jdN: 0 };
      const sname = nameMap[sid] || sid;
      const sm = stMap.get(sname) || { name: sname, spend: 0, net: 0, ord: 0, mtS: 0, tbS: 0, jdS: 0 };
      if (p === "美团外卖") { dm.mtS += spend; dm.mtN += net; sm.mtS += spend; totMtS += spend; totMtN += net; }
      else if (p === "淘宝闪购") { dm.tbS += spend; dm.tbN += net; sm.tbS += spend; totTbS += spend; totTbN += net; }
      else { dm.jdS += spend; dm.jdN += net; sm.jdS += spend; totJdS += spend; totJdN += net; }
      dayMap.set(d, dm);
      sm.spend += spend; sm.net += net; sm.ord += ord;
      stMap.set(sname, sm);
    }
    const totSpend = totMtS + totTbS + totJdS;
    const totNet = totMtN + totTbN + totJdN;
    promo = {
      available: true,
      jd_available: totJdS > 0,
      raw_store_entries: (PS.stores || []).length,
      dedup_stores: dedupSet.size,
      raw_id_count: rawIdCount,
      totals: {
        mtS: r2(totMtS), mtN: r2(totMtN),
        tbS: r2(totTbS), tbN: r2(totTbN),
        jdS: r2(totJdS), jdN: r2(totJdN),
        spend: r2(totSpend), net: r2(totNet),
        ratio: totNet > 0 ? r4(totSpend / totNet) : null,
      },
      daily: [...dayMap.values()].sort((a, b) => a.date.localeCompare(b.date)).map((x) => [x.date, r2(x.mtS), r2(x.mtN), r2(x.tbS), r2(x.tbN), r2(x.jdS), r2(x.jdN)]),
      stores: [...stMap.values()].map((x) => ({
        name: x.name, spend: r2(x.spend), net: r2(x.net), ord: x.ord,
        mtS: r2(x.mtS), tbS: r2(x.tbS), jdS: r2(x.jdS),
        ratio: x.net > 0 ? r4(x.spend / x.net) : null,
      })).sort((a, b) => b.spend - a.spend),
    };
  }

  // 毛利、单位经济、8 大子渠道单位经济、补贴剖析、漏斗断点、节律调整环比
  const PR = ctx.__PROFIT_DATA__;
  const PL = ctx.__PULSE__;
  let profit = {
    months: [], weeks: [], plat_summary: [], plat_month: [],
    unmatched_count: 0, unmatched_top: [],
    econ_summary: null, econ_stores: [], subsidy: null,
  };
  let deep = { channels: null, funnel_stores: [], wow: null, concentration: null, limits: [], subsidy_by_ch: [], subch_daily: null, subch_totals: [] };

  if (PR) {
    profit.months = (PR.months || []).map((m) => ({
      key: m.key, label: m.label, days: m.days, stores: m.stores,
      rev: r2(m.rev), cogs: r2(m.cogs), gross: r2(m.gross), gm: r2(m.gm),
      promo: r2(m.promo), fixed: r2(m.fixed), net: r2(m.net),
      rev_uncovered: r2(m.rev_uncovered || 0),
      uncovered_pct: (m.rev + (m.rev_uncovered || 0)) > 0 ? r4((m.rev_uncovered || 0) / (m.rev + (m.rev_uncovered || 0))) : 0,
    }));
    profit.weeks = (PR.weeks || []).map((w) => ({
      key: w.key, label: w.label, days: w.days, stores: w.stores,
      rev: r2(w.rev), cogs: r2(w.cogs), gross: r2(w.gross), gm: r2(w.gm),
      promo: r2(w.promo), fixed: r2(w.fixed), net: r2(w.net),
      rev_uncovered: r2(w.rev_uncovered || 0),
      uncovered_pct: (w.rev + (w.rev_uncovered || 0)) > 0 ? r4((w.rev_uncovered || 0) / (w.rev + (w.rev_uncovered || 0))) : 0,
    }));
    profit.plat_summary = (PR.plat_summary || []).map((p) => ({
      plat: p.plat, rev: r2(p.rev), covered_rev: r2(p.covered_rev), uncovered_rev: r2(p.uncovered_rev),
      cogs: r2(p.cogs), gross: r2(p.gross), gm: r2(p.gm), cost_days: p.cost_days, rev_days: p.rev_days,
    }));
    profit.plat_month = (PR.plat_month || []).map((x) => ({
      key: x.key, label: x.label, plat: x.plat,
      rev: r2(x.rev), cogs: r2(x.cogs), gross: r2(x.gross),
      gm: x.rev > 0 ? r2((x.gross / x.rev) * 100) : null,
      covered: !!x.covered,
    }));
    const umList = PR.unmatched || [];
    profit.unmatched_count = umList.length;
    const umMap = new Map();
    for (const u of umList) {
      const k = `${u.plat || ""}||${normSku(u.product)}`;
      const cur = umMap.get(k) || { plat: u.plat || "", product: normSku(u.product), qty: 0, reason: u.reason || "not_in_card" };
      cur.qty += +u.qty || 0;
      umMap.set(k, cur);
    }
    profit.unmatched_top = [...umMap.values()].sort((a, b) => b.qty - a.qty).slice(0, 15).map((x) => ({
      plat: x.plat, product: x.product, qty: Math.round(x.qty), reason: x.reason,
    }));
  }

  if (PL && PL.facts) {
    const pStores = (PL.dict && PL.dict.stores) || [];
    const pPlats = (PL.dict && PL.dict.plats) || PLATS;
    if (PL.facts.econ) {
      profit.econ_window = (PL.meta && PL.meta.window) || null;
      profit.econ_summary = PL.facts.econ.summary;
      profit.econ_stores = (PL.facts.econ.rows || []).map((r) => {
        const fixed = r2(r[5] || 0);
        return {
          name: pStores[r[0]] || `店#${r[0]}`,
          rev: r2(r[1]), ord: r[2], gross: r2(r[3]), promo: r2(r[4]),
          fixed, net: r2(r[6]), unitNet: r2(r[7]), unitMargin: r2(r[8]),
          breakevenOrd: r[9], gapPct: r[10], quad: r[11], fixedSuspicious: fixed <= 5000,
        };
      });
    }
    if (PL.facts.subsidy) {
      const sb = PL.facts.subsidy;
      profit.subsidy = {
        totals: sb.totals || null,
        merShare: sb.merShare,
        platShare: sb.platShare,
        merVsRevenue: sb.merVsRevenue,
        platRate: sb.platRate,
        winMerRate: sb.winMerRate,
        winPlatRate: sb.winPlatRate,
        winMer: sb.winMer,
        winPlat: sb.winPlat,
        winRev: sb.winRev,
        corr: sb.corr,
        // 压缩为 [date, platRate%, merRate%, orders, mer, plat, rev]
        series: (sb.series || []).map((x) => [x[0], x[1], x[2], x[3], x[5], x[6], x[7]]),
      };
    }
    if (PL.facts.channels) {
      deep.channels = {
        rows: (PL.facts.channels.rows || []).map((x) => ({
          plat: pPlats[x[0]] || PLATS[x[0]] || `平台${x[0]}`,
          pi: x[0], ch: x[1], orders: x[2],
          rev: r2(x[3]), net: r2(x[4]), cogs: r2(x[5]),
          gross: r2(x[6]), netGross: r2(x[7]),
          unitRev: r2(x[8]), unitCogs: r2(x[9]), unitGross: r2(x[10]),
          gmPct: r2(x[11]), netGmPct: r2(x[12]),
          avgItems: r2(x[13]), sharePct: r2(x[14]),
        })),
        migration: (PL.facts.channels.migration || []).map((x) => ({
          plat: pPlats[x[0]] || PLATS[x[0]] || `平台${x[0]}`,
          ch: x[1], diffUnitGross: r2(x[2]), ceiling: r2(x[3]), orders: x[4],
        })),
        note: PL.facts.channels.note || "",
      };
    }
    if (PL.facts.funnel && PL.facts.funnel.stores) {
      deep.funnel_bench = { medE2V: PL.facts.funnel.medianE2V, medV2O: PL.facts.funnel.medianV2O };
      deep.funnel_stores = PL.facts.funnel.stores.map((x) => ({
        name: pStores[x[0]] || `店#${x[0]}`,
        e2v: x[1], v2o: x[2], orders: x[3], rev: r2(x[4]),
        breakpoint: x[5], lagPct: x[6],
      }));
    }
    if (PL.facts.wow) deep.wow = PL.facts.wow;
    if (PL.facts.concentration) deep.concentration = PL.facts.concentration;
    if (PL.facts.limits) deep.limits = PL.facts.limits;
  }

  // 8 个细分子渠道 55 天日度演化（来自 cross_channel.js）
  const CC = ctx.__CROSS_CHAN__;
  if (CC && CC.chs && CC.meta && Array.isArray(CC.meta.days) && Array.isArray(CC.cube)) {
    const chCount = CC.chs.length;
    const dayBuckets = CC.meta.days.map(() => ({
      rev: new Array(chCount).fill(0),
      ord: new Array(chCount).fill(0),
      gross: new Array(chCount).fill(0),
    }));
    const totals = CC.chs.map((c) => ({
      idx: c.idx, plat: c.plat, ch: c.ch, k: c.k,
      ord: 0, rev: 0, cogs: 0,
    }));
    for (const r of CC.cube) {
      // [di, si, chIdx, ord, rev, cogs]
      const di = r[0], ci = r[2], ord = +r[3] || 0, rev = +r[4] || 0, cogs = +r[5] || 0;
      if (ci < 0 || ci >= chCount) continue;
      totals[ci].ord += ord;
      totals[ci].rev += rev;
      totals[ci].cogs += cogs;
      if (di >= 0 && di < dayBuckets.length) {
        dayBuckets[di].rev[ci] += rev;
        dayBuckets[di].ord[ci] += ord;
        dayBuckets[di].gross[ci] += (rev - cogs);
      }
    }
    deep.subch_daily = {
      chs: CC.chs.map((c) => ({ idx: c.idx, plat: c.plat, ch: c.ch, k: c.k })),
      rows: CC.meta.days.map((d, di) => [
        d,
        dayBuckets[di].rev.map(r2),
        dayBuckets[di].ord.map((v) => Math.round(v)),
        dayBuckets[di].gross.map(r2),
      ]),
    };
    deep.subch_totals = totals.map((t) => {
      const gross = t.rev - t.cogs;
      return {
        idx: t.idx, plat: t.plat, ch: t.ch, k: t.k,
        ord: Math.round(t.ord), rev: r2(t.rev), cogs: r2(t.cogs), gross: r2(gross),
        gmPct: t.rev > 0 ? r2((gross / t.rev) * 100) : null,
        unitGross: t.ord > 0 ? r2(gross / t.ord) : null,
      };
    });
  }

  // 8 个细分子渠道补贴汇总（来自 subsidy.js）
  const SB = ctx.__SUBSIDY__;
  const STORE_ALIAS = {
    "鲜东北饺子馆(常州邹区店)": "常州邹区",
    "鲜东北饺子馆（常州邹区店）": "常州邹区",
    "静安": "馆 静安",
    "长兴路": "馆 静安",
    "震美路": "无锡滨湖",
    "红油馄饨·烧粉·贵阳花溪": "贵阳花溪",
    "安徽芜湖": "-安徽芜湖",
    "平江万达": "苏州平江万达",
  };
  const canonStore = (nm) => STORE_ALIAS[nm] || nm;
  const workbuddyIssues = [];

  // 按三平台订单级 cross_channel.js 汇总各店真实实收/单量，用于校准 promo.stores 截断分母并体检 WorkBuddy 缺漏
  if (CC && CC.chs && Array.isArray(CC.stores) && Array.isArray(CC.cube) && CC.meta && Array.isArray(CC.meta.days) && CC.meta.days.length) {
    const ccStoreMap = new Map();
    for (const r of CC.cube) {
      const si = r[1], ci = r[2], ord = +r[3] || 0, rev = +r[4] || 0;
      const chObj = CC.chs[ci];
      const rawSt = CC.stores[si];
      if (!chObj || !rawSt) continue;
      const stName = canonStore(rawSt);
      let b = ccStoreMap.get(stName);
      if (!b) { b = { rev: 0, ord: 0, byPlat: { "美团外卖": 0, "淘宝闪购": 0, "京东外卖": 0 } }; ccStoreMap.set(stName, b); }
      b.rev += rev;
      b.ord += ord;
      if (chObj.plat in b.byPlat) b.byPlat[chObj.plat] += ord;
    }

    // 1) 校准 WorkBuddy daily.csv 历史缺日导致推广占比虚高的门店（如常州邹区）
    if (promo && Array.isArray(promo.stores)) {
      for (const x of promo.stores) {
        const cc = ccStoreMap.get(canonStore(x.name));
        if (cc && cc.rev > 0 && x.net > 0 && cc.rev > x.net * 1.5 && cc.ord > x.ord * 1.5) {
          const netRaw = r2(x.net);
          const ordRaw = Math.round(x.ord);
          const ratioRaw = r4(x.spend / x.net);
          const ccRev = r2(cc.rev);
          const ccOrd = Math.round(cc.ord);
          const ratioCal = r4(x.spend / cc.rev);
          x.net_raw = netRaw;
          x.ord_raw = ordRaw;
          x.ratio_raw = ratioRaw;
          x.net = ccRev;
          x.ord = ccOrd;
          x.ratio = ratioCal;
          x.calibrated = true;
          x.caliber_note = `WorkBuddy daily.csv 实收截断（¥${netRaw}/${ordRaw}单），已按三平台订单真实实收（¥${ccRev}/${ccOrd}单）校准推广占比（${r2(ratioRaw * 100)}% → ${r2(ratioCal * 100)}%）`;
          workbuddyIssues.push({
            severity: "high",
            store: x.name,
            type: "daily_history_truncated",
            title: `${x.name} 推广占比虚高（WorkBuddy daily.csv 缺历史日明细）`,
            detail: `WorkBuddy 仅统计 ${ordRaw} 单 / ¥${netRaw}，导致推广占比被错算为 ${r2(ratioRaw * 100)}%；按三平台订单真实实收 ¥${ccRev}（${ccOrd} 单）校准后真实推广占比为 ${r2(ratioCal * 100)}%。`,
            fix_action: `在 WorkBuddy 端从历史门店导出补录 ${x.name} 缺失日期进 daily.csv，并重跑 update.py / update_profit.py / build_promo_share.py`,
          });
        }
      }
    }

    // 2) 检查同窗口内 daily.csv 某平台 0 单但订单级表 >= 200 单的门店（疑似 stores.csv 缺平台 ID）
    const ccMinD = CC.meta.days[0];
    const ccMaxD = CC.meta.days[CC.meta.days.length - 1];
    const dailyPlatOrd = new Map();
    for (const r of rows) {
      const dt = DATES[r[0]];
      if (dt < ccMinD || dt > ccMaxD) continue;
      const st = STORES[r[1]];
      if (!st) continue;
      const pn = PLATS[r[2]];
      const key = `${st.name}||${pn}`;
      dailyPlatOrd.set(key, (dailyPlatOrd.get(key) || 0) + (r[6] || 0));
    }
    const canonSet = new Set(STORES.map((s) => s.name));
    for (const [stName, b] of ccStoreMap.entries()) {
      if (!canonSet.has(stName)) continue;
      for (const pn of ["美团外卖", "淘宝闪购", "京东外卖"]) {
        const ccOrd = Math.round(b.byPlat[pn] || 0);
        const dOrd = dailyPlatOrd.get(`${stName}||${pn}`) || 0;
        if (dOrd === 0 && ccOrd >= 200) {
          workbuddyIssues.push({
            severity: "high",
            store: stName,
            type: "platform_id_missing",
            title: `${stName} ${pn}在 daily.csv 中为 0 单（疑似缺平台 ID）`,
            detail: `${ccMinD}~${ccMaxD} 期间 WorkBuddy 日度底表 ${stName}「${pn}」为 0 单，但订单级账单实际有 ${ccOrd} 单。`,
            fix_action: `核查 WorkBuddy stores.csv 与主表「门店详情」中 ${stName} 的「${pn}」门店 ID 并补录历史日明细`,
          });
        }
      }
    }
  }
  const subByStorePort = new Map();
  if (SB && SB.chs && SB.cube) {
    const aggCh = SB.chs.map((c) => ({ plat: c.plat, ch: c.ch, orders: 0, act: 0, mer: 0, platSub: 0, rev: 0 }));
    for (const r of SB.cube) {
      // [di, si, chIdx, orders, act, mer, platSub, rev]
      const b = aggCh[r[2]];
      if (!b) continue;
      b.orders += r[3] || 0; b.act += r[4] || 0; b.mer += r[5] || 0; b.platSub += r[6] || 0; b.rev += r[7] || 0;
      const rawSt = SB.stores && SB.stores[r[1]];
      if (rawSt) {
        const key = `${canonStore(rawSt)}||${b.plat}|${b.ch}`;
        const spb = subByStorePort.get(key) || { act: 0, mer: 0, platSub: 0 };
        spb.act += r[4] || 0; spb.mer += r[5] || 0; spb.platSub += r[6] || 0;
        subByStorePort.set(key, spb);
      }
    }
    deep.subsidy_by_ch = aggCh.map((b) => ({
      plat: b.plat, ch: b.ch, orders: b.orders,
      mer: r2(b.mer), platSub: r2(b.platSub), rev: r2(b.rev),
      merShare: b.act > 0 ? r2(b.mer / b.act * 100) : null,
      platRate: b.rev > 0 ? r2(b.platSub / b.rev * 100) : null,
    }));
  }

  // 单店 × 8 端口穿透明细（L4 -> L5 -> L6）
  deep.store_ports = {};
  if (CC && CC.chs && Array.isArray(CC.stores) && Array.isArray(CC.cube)) {
    const spMap = new Map();
    for (const r of CC.cube) {
      const si = r[1], ci = r[2], ord = +r[3] || 0, rev = +r[4] || 0, cogs = +r[5] || 0;
      const chObj = CC.chs[ci];
      const rawSt = CC.stores[si];
      if (!chObj || !rawSt) continue;
      const stName = canonStore(rawSt);
      let ports = spMap.get(stName);
      if (!ports) { ports = new Map(); spMap.set(stName, ports); }
      let p = ports.get(ci);
      if (!p) { p = { ci, plat: chObj.plat, ch: chObj.ch, ord: 0, rev: 0, cogs: 0 }; ports.set(ci, p); }
      p.ord += ord; p.rev += rev; p.cogs += cogs;
    }
    for (const [stName, ports] of spMap.entries()) {
      const arr = [];
      for (const p of ports.values()) {
        if (p.ord <= 0 && p.rev <= 0) continue;
        const gross = p.rev - p.cogs;
        const sbEntry = subByStorePort.get(`${stName}||${p.plat}|${p.ch}`) || null;
        arr.push({
          ci: p.ci,
          plat: p.plat,
          ch: p.ch,
          ord: Math.round(p.ord),
          rev: r2(p.rev),
          cogs: r2(p.cogs),
          gross: r2(gross),
          gmPct: p.rev > 0 ? r2((gross / p.rev) * 100) : null,
          unitGross: p.ord > 0 ? r2(gross / p.ord) : null,
          merSub: sbEntry ? r2(sbEntry.mer) : null,
          platSub: sbEntry ? r2(sbEntry.platSub) : null,
          merShare: sbEntry && sbEntry.act > 0 ? r2((sbEntry.mer / sbEntry.act) * 100) : null,
        });
      }
      arr.sort((a, b) => b.rev - a.rev);
      if (arr.length) deep.store_ports[stName] = arr;
    }
  }

  // 运营前瞻：节假日/饺子节点 + 14 城未来 7 天天气 + 优先级行动剧本与单店处方
  const OPS = ctx.__OPS_DATA__;
  let forecast = { holidays: [], weather: [], recs: [], store_recs: {}, updated_at: null };
  if (OPS) {
    forecast.updated_at = (OPS.meta && OPS.meta.generated_at) || null;
    forecast.holidays = (OPS.holidays || []).slice(0, 10).map((h) => ({
      date: h.date, name: h.name, type: h.type, demand: h.demand, dumpling: !!h.dumpling,
      actions: (h.actions || []).slice(0, 3),
    }));
    forecast.weather = (OPS.weather || []).filter((w) => !w.error).map((w) => ({
      city: normCity(w.city),
      rain_days: w.rain_days || 0,
      days: (w.days || []).slice(0, 7).map((d) => ({
        date: d.date,
        desc: d.desc || "",
        tmax: d.tmax != null ? (Math.abs(d.tmax) < 0.05 ? 0 : d.tmax) : null,
        tmin: d.tmin != null ? (Math.abs(d.tmin) < 0.05 ? 0 : d.tmin) : null,
        rain: !!d.rain,
        snow: !!d.snow,
        precip: d.precip || 0,
      })),
    }));
    forecast.recs = (OPS.recs || [])
      .slice()
      .sort((a, b) => (b.priority_score || 0) - (a.priority_score || 0))
      .slice(0, 10)
      .map((r) => ({
        kind: r.kind || "ops",
        date: r.date || "",
        days_until: r.days_until != null ? r.days_until : null,
        title: r.title || "",
        priority: r.priority || "中",
        priority_score: r.priority_score || 0,
        actions: (r.actions || []).slice(0, 4),
        evidence: (r.evidence || []).slice(0, 4),
      }));
    const sRecs = {};
    for (const sr of (OPS.store_recs || [])) {
      if (!sr || !sr.store) continue;
      sRecs[sr.store] = {
        flags: sr.flags || [],
        priority: sr.priority || "中",
        priority_score: sr.priority_score || 0,
        title: sr.title || "",
        actions: (sr.actions || []).slice(0, 4),
        evidence: (sr.evidence || []).slice(0, 3),
      };
    }
    forecast.store_recs = sRecs;
  }

  // 今日实时快照（realtime_data.js，保留独立实时口径，京东无全量营业额留 null 不估算）
  const RT = ctx.__REALTIME_DATA__ || null;
  let realtime = null;
  if (RT && RT.generatedAt) {
    const normRtStore = (s) => ({
      name: s.name || "",
      city: s.city && s.city !== "—" ? normCity(s.city) : "—",
      shopId: s.shopId != null ? String(s.shopId) : "",
      income: r2(s.income),
      validOrders: s.validOrders != null ? Math.round(s.validOrders) : null,
      score: s.score != null ? r2(s.score) : null,
      exposureUv: s.exposureUv != null ? Math.round(s.exposureUv) : null,
    });
    const mt = RT.meituan || null;
    const tb = RT.tb || null;
    const jd = RT.jd || null;
    realtime = {
      generatedAt: RT.generatedAt,
      sources: Array.isArray(RT.sources) ? RT.sources : [],
      summary: RT.summary || null,
      meituan: mt ? {
        status: mt.status || "ok",
        realtime: mt.realtime || null,
        yesterday: mt.yesterday || null,
        traffic: mt.traffic || null,
        topStoresLabel: mt.topStoresLabel || "",
        topStoresByIncome: (mt.topStoresByIncome || []).map(normRtStore),
      } : null,
      tb: tb ? {
        status: tb.status || "ok",
        orders: tb.orders || null,
        traffic: tb.traffic || null,
        topStoresLabel: tb.topStoresLabel || "",
        topStoresByIncome: (tb.topStoresByIncome || []).map(normRtStore),
        note: tb.note || "",
      } : null,
      jd: jd ? {
        status: jd.status || "ok",
        orgName: jd.orgName || "",
        stores: jd.stores || null,
        realtime: jd.realtime ? Object.assign({}, jd.realtime, {
          turnover: jd.realtime.turnover != null && isFinite(jd.realtime.turnover) ? r2(jd.realtime.turnover) : null,
        }) : null,
        orders: jd.orders || null,
        traffic: jd.traffic || null,
        topStoresLabel: jd.topStoresLabel || "",
        topStoresByIncome: (jd.topStoresByIncome || []).map(normRtStore),
        note: jd.note || "",
      } : null,
    };
  }

  const decM = profit.months.find((m) => m.key === "2026-12");
  const TGT = ctx.__DASHBOARD_TARGETS__ || null;
  const storeDailyTarget = TGT && Number(TGT.storeDailyNet) > 0 ? Number(TGT.storeDailyNet) : 3600;

  return {
    meta: {
      schema: "xdb-online-v6",
      version: ver,
      updated_at: D.meta.updated_at,
      realtime_at: realtime ? realtime.generatedAt : null,
      store_daily_target: storeDailyTarget,
      date_min: DATES[0],
      date_max: DATES[DATES.length - 1],
      days: DATES.length,
      platforms: PLATS,
      stores_count: STORES.length,
      cities_count: NORM_CITY_SET.size,
      rows_count: rows.length,
      spike_days: spikeDays,
      source_label: sourceLabel,
      dashboard_role: "深度经营分析台",
      realtime_board_url: `${BASE_URL}/?sharecode=${SHARECODE}`,
    },
    dates: DATES,
    stores: STORES,
    score_keys: SCORE_KEYS,
    rows,
    daily_ext,
    store_exp,
    products,
    promo,
    profit,
    deep,
    forecast,
    realtime,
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
      dec_uncovered_pct: decM ? decM.uncovered_pct : 0,
      spike_days: spikeDays,
      workbuddy_issues: workbuddyIssues,
    },
  };
}

function main() {
  const args = process.argv.slice(2);
  const fromUrl = args.includes("--from-url");
  const skipOrders = args.includes("--skip-orders");
  const allowRollback = args.includes("--allow-rollback");
  const doPush = args.includes("--push");
  const localIdx = args.indexOf("--local");
  const outHtmlIdx = args.indexOf("--out-html");
  const outHtml = outHtmlIdx >= 0 ? path.resolve(ROOT, args[outHtmlIdx + 1]) : path.join(ROOT, "index.html");

  let loaded;
  if (fromUrl) {
    const res = fetchFromUrl(!skipOrders);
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

  // 防回退闸门 & 无损保留周维深度审计 raw_audit
  if (fs.existsSync(outJson)) {
    try {
      const existing = JSON.parse(fs.readFileSync(outJson, "utf8"));
      const oldMax = existing.meta && existing.meta.date_max;
      if (!allowRollback && oldMax && payload.meta.date_max < oldMax) {
        console.error(`[GUARD] 拒绝回退：源站 date_max=${payload.meta.date_max} 早于本地 ${oldMax}（如需强制覆盖请传 --allow-rollback）`);
        process.exit(1);
      }
      if (existing.raw_audit && !payload.raw_audit) {
        payload.raw_audit = existing.raw_audit;
        payload.meta.raw_audit_at = (existing.meta && existing.meta.raw_audit_at) || (existing.raw_audit.meta && existing.raw_audit.meta.built_at) || null;
        console.log(`[PRESERVE] 已保留现有周维 raw_audit（built_at=${payload.meta.raw_audit_at || "—"}）`);
      }
      if (existing.promo && existing.promo.mt_dec_caliber && fromUrl) {
        console.log(`[INFO] 本地曾有美团推广流水校准（${existing.promo.mt_dec_caliber.period || "12月"}），若本机有新流水请继续运行 auto/etl/calibrate_mt_promo.py`);
      }
    } catch (e) {
      console.warn("[GUARD] 读取现有 latest.json 跳过防回退校验:", e.message);
    }
  }
  const wbCount = (payload.quality && payload.quality.workbuddy_issues) ? payload.quality.workbuddy_issues.length : 0;
  if (wbCount) {
    console.log(`[AUDIT] 检出 ${wbCount} 项 WorkBuddy 源数据待改正问题:`, payload.quality.workbuddy_issues.map((i) => i.title).join(" | "));
  }
  const jsonText = JSON.stringify(payload);
  fs.writeFileSync(outJson, jsonText, "utf8");
  console.log(`[OK-V4] 写入 ${outJson} (${(Buffer.byteLength(jsonText, "utf8") / 1024).toFixed(1)} KB) | ${payload.meta.date_min} ~ ${payload.meta.date_max} (${payload.meta.days}天, ${payload.meta.stores_count}店)${payload.meta.realtime_at ? ` | 实时: ${payload.meta.realtime_at}` : ""}`);

  if (outHtml && fs.existsSync(outHtml)) {
    const html = fs.readFileSync(outHtml, "utf8");
    const marker = /<!--DATA_START-->[\s\S]*?<!--DATA_END-->/;
    if (marker.test(html)) {
      const next = html.replace(
        marker,
        `<!--DATA_START--><script id="xdb-data" type="application/json">${jsonText.replace(/<\//g, "<\\/")}</script><!--DATA_END-->`
      );
      fs.writeFileSync(outHtml, next, "utf8");
      console.log(`[OK-V4] 已同步更新内嵌数据: ${outHtml}`);
    }
  }

  if (doPush) {
    console.log("[GIT] 正在提交并推送到线上仓库...");
    execSync("git add data/latest.json index.html", { cwd: ROOT, stdio: "inherit" });
    try {
      execSync(`git commit -m "data: sync v4 ${payload.meta.date_max} (${payload.meta.version})"`, { cwd: ROOT, stdio: "inherit" });
      execSync("git push", { cwd: ROOT, stdio: "inherit" });
      console.log("[GIT] 推送完成！");
    } catch (e) {
      console.log("[GIT] 无变化或跳过：", e.message);
    }
  }
}

main();
