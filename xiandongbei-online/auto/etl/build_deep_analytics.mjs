#!/usr/bin/env node
/**
 * 鲜东北 V6.5 — 深度经营分析预计算引擎（零第三方依赖，纯 Node.js ESM）
 *
 * 读取 data/latest.json，计算并写入 `deep_analysis` 节点：
 *   1. pnl_bridge        12月真实净利校准瀑布（剔冬至 / 扣隐性账单费 / 补19店缺失固成）
 *   2. platform_pnl      三平台月度与12月真实贡献利润（毛利 - 推广 - 隐性非推广）
 *   3. cohort_sssg       开业批次与同店增长 + 10月老店回落平台归因 + 新老客漏斗
 *   4. owner_benchmark   直营标杆 vs 各负责人六维对标与毛利释放空间
 *   5. solstice_review   冬至 12-22 大考复盘（8子渠道爆发倍数 + 爆发/产能撞顶榜）
 *   6. dow_rhythm        全期非峰值日归一化星期节律指数（周一..周日）
 *   7. store_deep        门店深度画像字典（按 store.name 索引）
 *   8. data_anomalies_v7 深度口径异常自动检出（推广断层/虚高、京东子渠道缺口、未映射端口）
 *
 * 用法：
 *   node build_deep_analytics.mjs
 *   node build_deep_analytics.mjs --json path/to/latest.json --html path/to/index.html
 *   node build_deep_analytics.mjs --html ""   (仅更新 JSON，不改 HTML)
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_ONLINE_DIR = path.resolve(__dirname, "..", "..");

function parseArgs(argv) {
  const opts = {
    json: path.join(DEFAULT_ONLINE_DIR, "data", "latest.json"),
    html: path.join(DEFAULT_ONLINE_DIR, "index.html"),
  };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--json" && i + 1 < argv.length) opts.json = argv[++i];
    else if (argv[i] === "--html" && i + 1 < argv.length) opts.html = argv[++i];
  }
  return opts;
}

const r2 = (v) => (v == null || !Number.isFinite(v) ? null : Math.round(v * 100) / 100);
const r1 = (v) => (v == null || !Number.isFinite(v) ? null : Math.round(v * 10) / 10);
const r4 = (v) => (v == null || !Number.isFinite(v) ? null : Math.round(v * 10000) / 10000);
const median = (arr) => {
  const s = arr.filter((x) => x != null && Number.isFinite(x)).sort((a, b) => a - b);
  if (!s.length) return 0;
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
};

function versionNow() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

function builtAtNow() {
  // Use Asia/Shanghai display time if available, else local
  try {
    const fmt = new Intl.DateTimeFormat("sv-SE", {
      timeZone: "Asia/Shanghai",
      year: "numeric", month: "2-digit", day: "2-digit",
      hour: "2-digit", minute: "2-digit", hour12: false,
    });
    return fmt.format(new Date()).replace("T", " ");
  } catch {
    const d = new Date();
    const p = (n) => String(n).padStart(2, "0");
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
  }
}

function assertNoNonFinite(obj, trail = "root") {
  if (typeof obj === "number") {
    if (!Number.isFinite(obj)) throw new Error(`Non-finite number at ${trail}: ${obj}`);
    return;
  }
  if (Array.isArray(obj)) {
    for (let i = 0; i < obj.length; i++) assertNoNonFinite(obj[i], `${trail}[${i}]`);
    return;
  }
  if (obj && typeof obj === "object") {
    for (const [k, v] of Object.entries(obj)) assertNoNonFinite(v, `${trail}.${k}`);
  }
}

function computeDeepAnalysis(d) {
  const dates = d.dates || [];
  const stores = d.stores || [];
  const rows = d.rows || [];
  const dailyExt = d.daily_ext || [];
  const platforms = (d.meta && d.meta.platforms) || ["美团外卖", "淘宝闪购", "京东外卖"];
  const spikeList = (d.meta && d.meta.spike_days) || [];
  const spikeDates = new Set(spikeList.map((s) => s.date));
  const decSpikeDates = new Set([...spikeDates].filter((dt) => dt.startsWith("2026-12")));
  const normalDates = dates.filter((dt) => !spikeDates.has(dt));

  const stById = new Map(stores.map((s) => [s.i, s]));
  const stByName = new Map(stores.map((s) => [s.name, s]));
  const econStores = (d.profit && d.profit.econ_stores) || [];
  const econMap = new Map(econStores.map((s) => [s.name, s]));

  const promoDaily = (d.promo && d.promo.daily) || [];
  const promoByDate = new Map(promoDaily.map((r) => [r[0], r]));
  const hf = (d.raw_audit && d.raw_audit.hidden_fees) || {};
  const hfByPlat = new Map(((hf.by_plat) || []).map((x) => [x.plat, x]));

  const m12 = ((d.profit && d.profit.months) || []).find((m) => m.key === "2026-12") || null;

  // ---------- 1. pnl_bridge (12月真实净利校准瀑布) ----------
  let solsticeRev = 0;
  let solsticeOrd = 0;
  let solsticePromo = 0;
  for (const r of rows) {
    const dt = dates[r[0]];
    if (!decSpikeDates.has(dt)) continue;
    solsticeRev += Number(r[3]) || 0;
    solsticeOrd += Number(r[6]) || 0;
  }
  for (const sd of decSpikeDates) {
    const pr = promoByDate.get(sd);
    if (pr) solsticePromo += (Number(pr[1]) || 0) + (Number(pr[3]) || 0) + (Number(pr[5]) || 0);
  }
  const m12Days = m12 ? Number(m12.days) || 26 : 26;
  const m12Net = m12 ? Number(m12.net) || 0 : 0;
  const m12Rev = m12 ? Number(m12.rev) || 0 : 0;
  const m12Gm = m12 ? Number(m12.gm) || 0 : 0;
  const solsticeGrossEst = solsticeRev * (m12Gm / 100);
  const solsticeContribEst = solsticeGrossEst - solsticePromo;
  const normalBookNet = m12Net - solsticeContribEst;
  const normalRev = m12Rev - solsticeRev;

  const hiddenInsurance = Number(hf.insurance_total) || 0;
  const hiddenPenalty = Number(hf.penalty_total) || 0;
  const hiddenNonPromo = hiddenInsurance + hiddenPenalty;
  const hiddenBillPromo = Number(hf.bill_promo_total) || 0;
  const afterHiddenNet = normalBookNet - hiddenNonPromo;

  const normalFixedVals = econStores
    .filter((s) => !s.fixedSuspicious && (Number(s.fixed) || 0) >= 5000)
    .map((s) => Number(s.fixed));
  const medFixed30d = median(normalFixedVals);

  const missingFixedStores = econStores
    .filter((s) => s.fixedSuspicious)
    .map((s) => {
      const recFixed = Number(s.fixed) || 0;
      const gap30 = Math.max(0, medFixed30d - recFixed);
      const gap26 = gap30 * (m12Days / 30);
      const stMeta = stByName.get(s.name);
      return {
        name: s.name,
        owner: stMeta ? (stMeta.owner || "未分配") : "未分配",
        city: stMeta ? (stMeta.city || "未标注") : "未标注",
        rev: r2(Number(s.rev) || 0),
        recorded_fixed: r2(recFixed),
        gap_30d: r2(gap30),
        gap_26d: r2(gap26),
        book_net: r2(Number(s.net) || 0),
        adj_net_30d: r2((Number(s.net) || 0) - gap30),
      };
    })
    .sort((a, b) => b.gap_30d - a.gap_30d);

  const missingFixedMap = new Map(missingFixedStores.map((x) => [x.name, x]));
  const missingFixedEst30d = missingFixedStores.reduce((a, x) => a + x.gap_30d, 0);
  const missingFixedEst26d = missingFixedStores.reduce((a, x) => a + x.gap_26d, 0);

  const fullCostNetInclSolstice = m12Net - hiddenNonPromo - missingFixedEst26d;
  const fullCostNetNormal = normalBookNet - hiddenNonPromo - missingFixedEst26d;

  const pnl_bridge = {
    period: "2026-12",
    days: m12Days,
    normal_days: m12Days - decSpikeDates.size,
    reported_rev: r2(m12Rev),
    reported_net: r2(m12Net),
    reported_gm_pct: r2(m12Gm),
    reported_margin: m12Rev > 0 ? r2((m12Net / m12Rev) * 100) : null,
    solstice_rev: r2(solsticeRev),
    solstice_ord: solsticeOrd,
    solstice_promo: r2(solsticePromo),
    solstice_gross_est: r2(solsticeGrossEst),
    solstice_contrib_est: r2(solsticeContribEst),
    normal_rev: r2(normalRev),
    normal_book_net: r2(normalBookNet),
    hidden_insurance: r2(hiddenInsurance),
    hidden_penalty: r2(hiddenPenalty),
    hidden_non_promo: r2(hiddenNonPromo),
    hidden_bill_promo: r2(hiddenBillPromo),
    after_hidden_net: r2(afterHiddenNet),
    med_fixed_30d: r2(medFixed30d),
    susp_fixed_count: missingFixedStores.length,
    missing_fixed_est_30d: r2(missingFixedEst30d),
    missing_fixed_est_26d: r2(missingFixedEst26d),
    full_cost_net_incl_solstice: r2(fullCostNetInclSolstice),
    full_cost_net_normal: r2(fullCostNetNormal),
    full_cost_margin_incl_solstice: m12Rev > 0 ? r2((fullCostNetInclSolstice / m12Rev) * 100) : null,
    full_cost_margin_normal: normalRev > 0 ? r2((fullCostNetNormal / normalRev) * 100) : null,
    missing_fixed_stores: missingFixedStores,
  };

  // ---------- 2. platform_pnl (三平台月度与12月贡献利润) ----------
  const promoByMP = new Map();
  for (const pr of promoDaily) {
    const m = String(pr[0]).slice(0, 7);
    const vals = [
      ["美团外卖", Number(pr[1]) || 0],
      ["淘宝闪购", Number(pr[3]) || 0],
      ["京东外卖", Number(pr[5]) || 0],
    ];
    for (const [p, sp] of vals) {
      const k = `${m}|${p}`;
      promoByMP.set(k, (promoByMP.get(k) || 0) + sp);
    }
  }
  const ordByMP = new Map();
  for (const r of rows) {
    const dt = dates[r[0]];
    const m = dt.slice(0, 7);
    const p = platforms[r[2]];
    const k = `${m}|${p}`;
    ordByMP.set(k, (ordByMP.get(k) || 0) + (Number(r[6]) || 0));
  }
  const platMonth = (d.profit && d.profit.plat_month) || [];
  const by_month = platMonth.map((pm) => {
    const k = `${pm.key}|${pm.plat}`;
    const rev = Number(pm.rev) || 0;
    const cogs = Number(pm.cogs) || 0;
    const gross = Number(pm.gross) || 0;
    const promo = promoByMP.get(k) || 0;
    const ord = ordByMP.get(k) || 0;
    const contrib = gross - promo;
    return {
      key: pm.key,
      label: pm.label,
      plat: pm.plat,
      rev: r2(rev),
      cogs: r2(cogs),
      gross: r2(gross),
      gm_pct: r2(pm.gm),
      promo: r2(promo),
      promo_pct: rev > 0 ? r2((promo / rev) * 100) : null,
      contrib: r2(contrib),
      contrib_pct: rev > 0 ? r2((contrib / rev) * 100) : null,
      ord,
      unit_gross: ord > 0 ? r2(gross / ord) : null,
      unit_contrib: ord > 0 ? r2(contrib / ord) : null,
      covered: Boolean(pm.covered),
    };
  });

  const dec_summary = by_month
    .filter((x) => x.key === "2026-12")
    .map((x) => {
      const h = hfByPlat.get(x.plat) || {};
      const hNonPromo = (Number(h.insurance) || 0) + (Number(h.penalties) || 0);
      const hBillPromo = h.bill_promo != null ? Number(h.bill_promo) : null;
      const netAfter = x.contrib - hNonPromo;
      return {
        ...x,
        hidden_non_promo: r2(hNonPromo),
        hidden_bill_promo: hBillPromo != null ? r2(hBillPromo) : null,
        hidden_penalties_known: h.penalties != null,
        net_contrib_after_hidden: r2(netAfter),
        net_contrib_pct: x.rev > 0 ? r2((netAfter / x.rev) * 100) : null,
        unit_net_contrib: x.ord > 0 ? r2(netAfter / x.ord) : null,
      };
    });

  const platform_pnl = { by_month, dec_summary };

  // ---------- 3. cohort_sssg (开业批次与同店增长 + 老店回落归因 + 新老客漏斗) ----------
  const cohortOf = (s) => {
    if (!s.first_date || (Number(s.active_days) || 0) < 3) return "inactive";
    if (s.first_date <= "2026-10-31") return "oct";
    if (s.first_date <= "2026-11-30") return "nov";
    return "dec";
  };
  const cohortDefs = [
    { key: "oct", label: "10月老店" },
    { key: "nov", label: "11月新店" },
    { key: "dec", label: "12月新店" },
  ];
  const cohortMap = { oct: [], nov: [], dec: [], inactive: [] };
  for (const s of stores) cohortMap[cohortOf(s)].push(s);

  const monthKeys = [...new Set(dates.map((dt) => dt.slice(0, 7)))].sort();
  const cohorts = cohortDefs.map(({ key, label }) => {
    const ids = new Set(cohortMap[key].map((s) => s.i));
    const bucket = {};
    for (const r of rows) {
      if (!ids.has(r[1])) continue;
      const dt = dates[r[0]];
      if (spikeDates.has(dt)) continue;
      const m = dt.slice(0, 7);
      if (!bucket[m]) bucket[m] = { net: 0, ord: 0, sd: new Set(), pNet: [0, 0, 0] };
      const b = bucket[m];
      b.net += Number(r[3]) || 0;
      b.ord += Number(r[6]) || 0;
      if ((Number(r[3]) || 0) > 0 || (Number(r[6]) || 0) > 0) b.sd.add(`${r[0]}_${r[1]}`);
      b.pNet[r[2]] += Number(r[3]) || 0;
    }
    const months = {};
    for (const m of monthKeys) {
      const b = bucket[m];
      if (!b || b.sd.size === 0) continue;
      const n = b.sd.size;
      months[m] = {
        store_days: n,
        net: r2(b.net),
        ord: b.ord,
        avg_sd: r1(b.net / n),
        ord_sd: r1(b.ord / n),
        aov: b.ord > 0 ? r2(b.net / b.ord) : null,
        mt_pct: b.net > 0 ? r1((b.pNet[0] / b.net) * 100) : null,
        tb_pct: b.net > 0 ? r1((b.pNet[1] / b.net) * 100) : null,
        jd_pct: b.net > 0 ? r1((b.pNet[2] / b.net) * 100) : null,
      };
    }
    return { cohort: key, label, store_count: cohortMap[key].length, months };
  });

  // Oct same-store diagnostic
  const octIds = new Set(cohortMap.oct.map((s) => s.i));
  const octDiagB = {};
  const octPlatB = {};
  for (const r of rows) {
    if (!octIds.has(r[1])) continue;
    const dt = dates[r[0]];
    if (spikeDates.has(dt)) continue;
    const m = dt.slice(0, 7);
    if (!octDiagB[m]) octDiagB[m] = { sd: new Set(), net: 0, ord: 0, exp: 0, vis: 0, newc: 0, repc: 0, scSum: 0, scN: 0 };
    const b = octDiagB[m];
    b.sd.add(`${r[0]}_${r[1]}`);
    b.net += Number(r[3]) || 0;
    b.ord += Number(r[6]) || 0;
    b.exp += Number(r[8]) || 0;
    b.vis += Number(r[9]) || 0;
    b.newc += Number(r[10]) || 0;
    b.repc += Number(r[11]) || 0;
    if (r[13] != null && Number.isFinite(Number(r[13]))) { b.scSum += Number(r[13]); b.scN++; }

    if (m === "2026-11" || m === "2026-12") {
      const pk = `${m}|${r[2]}`;
      if (!octPlatB[pk]) octPlatB[pk] = { sd: new Set(), net: 0, ord: 0, exp: 0, vis: 0 };
      const pb = octPlatB[pk];
      pb.sd.add(`${r[0]}_${r[1]}`);
      pb.net += Number(r[3]) || 0;
      pb.ord += Number(r[6]) || 0;
      pb.exp += Number(r[8]) || 0;
      pb.vis += Number(r[9]) || 0;
    }
  }
  const oct_same_store_diag = monthKeys
    .filter((m) => octDiagB[m] && octDiagB[m].sd.size > 0)
    .map((m) => {
      const b = octDiagB[m];
      const n = b.sd.size;
      const totC = b.newc + b.repc;
      return {
        month: m,
        store_days: n,
        avg_sd: r1(b.net / n),
        ord_sd: r1(b.ord / n),
        aov: b.ord > 0 ? r2(b.net / b.ord) : null,
        exp_sd: Math.round(b.exp / n),
        vis_sd: Math.round(b.vis / n),
        e2v: b.exp > 0 ? r2((b.vis / b.exp) * 100) : null,
        v2o: b.vis > 0 ? r2((b.ord / b.vis) * 100) : null,
        new_sd: r1(b.newc / n),
        rep_sd: r1(b.repc / n),
        rep_share: totC > 0 ? r1((b.repc / totC) * 100) : null,
        score: b.scN > 0 ? r2(b.scSum / b.scN) : null,
      };
    });

  const nov_vs_dec_by_plat = platforms.map((plat, pi) => {
    const fmt = (m) => {
      const b = octPlatB[`${m}|${pi}`];
      if (!b || !b.sd.size) return null;
      const n = b.sd.size;
      return {
        avg_sd: r1(b.net / n),
        ord_sd: r1(b.ord / n),
        aov: b.ord > 0 ? r2(b.net / b.ord) : null,
        exp_sd: Math.round(b.exp / n),
        e2v: b.exp > 0 ? r2((b.vis / b.exp) * 100) : null,
        v2o: b.vis > 0 ? r2((b.ord / b.vis) * 100) : null,
      };
    };
    const nov = fmt("2026-11");
    const dec = fmt("2026-12");
    return {
      plat,
      pi,
      nov,
      dec,
      rev_delta_pct: nov && dec && nov.avg_sd > 0 ? r1(((dec.avg_sd - nov.avg_sd) / nov.avg_sd) * 100) : null,
      exp_delta_pct: nov && dec && nov.exp_sd > 0 ? r1(((dec.exp_sd - nov.exp_sd) / nov.exp_sd) * 100) : null,
    };
  });

  // Customer funnel monthly from daily_ext (excl. spikes)
  const fmB = {};
  for (const e of dailyExt) {
    const dt = dates[e[0]];
    if (!dt || spikeDates.has(dt)) continue;
    const m = dt.slice(0, 7);
    if (!fmB[m]) fmB[m] = { days: new Set(), expNew: 0, visNew: 0, expOld: 0, visOld: 0, newc: 0, repc: 0 };
    const b = fmB[m];
    b.days.add(dt);
    b.expNew += Number(e[4]) || 0;
    b.visNew += Number(e[5]) || 0;
    b.expOld += Number(e[6]) || 0;
    b.visOld += Number(e[7]) || 0;
    b.newc += Number(e[8]) || 0;
    b.repc += Number(e[9]) || 0;
  }
  const customer_funnel_monthly = monthKeys
    .filter((m) => fmB[m])
    .map((m) => {
      const b = fmB[m];
      const totC = b.newc + b.repc;
      return {
        month: m,
        days: b.days.size,
        newc: Math.round(b.newc),
        repc: Math.round(b.repc),
        rep_share: totC > 0 ? r1((b.repc / totC) * 100) : null,
        new_e2v: b.expNew > 0 ? r2((b.visNew / b.expNew) * 100) : null,
        old_e2v: b.expOld > 0 ? r2((b.visOld / b.expOld) * 100) : null,
        new_v2o: b.visNew > 0 ? r2((b.newc / b.visNew) * 100) : null,
        old_v2o: b.visOld > 0 ? r2((b.repc / b.visOld) * 100) : null,
      };
    });

  const cohort_sssg = { cohorts, oct_same_store_diag, nov_vs_dec_by_plat, customer_funnel_monthly };

  // ---------- 4. owner_benchmark (直营标杆 vs 各负责人六维对标) ----------
  const storePortsObj = (d.deep && d.deep.store_ports) || {};
  const LOW_GM_CHS = new Set(["拼好饭", "爆品团", "包销"]);
  const portStatByStore = new Map();
  for (const [sname, ports] of Object.entries(storePortsObj)) {
    let rev = 0, gross = 0, ord = 0, main = 0, low = 0;
    for (const p of ports) {
      rev += Number(p.rev) || 0;
      gross += Number(p.gross) || 0;
      ord += Number(p.ord) || 0;
      if (p.ch === "主站") main += Number(p.rev) || 0;
      if (LOW_GM_CHS.has(p.ch)) low += Number(p.rev) || 0;
    }
    portStatByStore.set(sname, { rev, gross, ord, main, low });
  }

  // Dec normal per-store stats (used for both owner_benchmark and solstice_review)
  const stDecNorm = new Map();
  const stDecSpike = new Map();
  const stDecScore = new Map();
  let decNormTotalRev = 0, decNormTotalOrd = 0;
  const decNormDaySet = new Set();
  for (const r of rows) {
    const dt = dates[r[0]];
    if (dt < "2026-12-01") continue;
    const st = stById.get(r[1]);
    if (!st) continue;
    const net = Number(r[3]) || 0;
    const ord = Number(r[6]) || 0;
    if (decSpikeDates.has(dt)) {
      const sp = stDecSpike.get(st.name) || { net: 0, ord: 0 };
      sp.net += net; sp.ord += ord;
      stDecSpike.set(st.name, sp);
    } else {
      decNormTotalRev += net;
      decNormTotalOrd += ord;
      decNormDaySet.add(dt);
      const nb = stDecNorm.get(st.name) || { net: 0, ord: 0, days: new Set() };
      nb.net += net; nb.ord += ord;
      if (net > 0 || ord > 0) nb.days.add(dt);
      stDecNorm.set(st.name, nb);
    }
    if (r[13] != null && Number.isFinite(Number(r[13]))) {
      const sc = stDecScore.get(st.name) || { sum: 0, n: 0 };
      sc.sum += Number(r[13]); sc.n++;
      stDecScore.set(st.name, sc);
    }
  }

  const ownerOrder = ["直营店", "喆马", "付闯", "老板"];
  const ownerMap = new Map();
  for (const s of stores) {
    const o = s.owner || "未分配";
    if (o === "未分配" && (Number(s.active_days) || 0) < 3) continue;
    if (!ownerMap.has(o)) {
      ownerMap.set(o, {
        owner: o, total_stores: 0, active_dec: 0,
        dec_norm_net: 0, dec_norm_sd: 0,
        rev30: 0, gross30: 0, promo30: 0, net30_book: 0,
        susp_fixed_count: 0, fixed_gap_30d: 0, loss_count: 0,
        port_rev: 0, port_gross: 0, port_ord: 0, port_main: 0, port_low: 0,
        scSum: 0, scN: 0,
      });
    }
    const b = ownerMap.get(o);
    b.total_stores++;
    const dn = stDecNorm.get(s.name);
    if (dn && dn.days.size > 0) {
      b.active_dec++;
      b.dec_norm_net += dn.net;
      b.dec_norm_sd += dn.days.size;
    }
    const e = econMap.get(s.name);
    if (e) {
      b.rev30 += Number(e.rev) || 0;
      b.gross30 += Number(e.gross) || 0;
      b.promo30 += Number(e.promo) || 0;
      b.net30_book += Number(e.net) || 0;
      if (e.fixedSuspicious) {
        b.susp_fixed_count++;
        const mf = missingFixedMap.get(s.name);
        if (mf) b.fixed_gap_30d += mf.gap_30d;
      }
      if ((Number(e.net) || 0) < 0) b.loss_count++;
    }
    const ps = portStatByStore.get(s.name);
    if (ps) {
      b.port_rev += ps.rev; b.port_gross += ps.gross; b.port_ord += ps.ord;
      b.port_main += ps.main; b.port_low += ps.low;
    }
    const sc = stDecScore.get(s.name);
    if (sc && sc.n > 0) { b.scSum += sc.sum; b.scN += sc.n; }
  }

  const ownerRawList = [...ownerMap.values()].map((b) => {
    const gmPct = b.rev30 > 0 ? (b.gross30 / b.rev30) * 100 : null;
    return {
      owner: b.owner,
      total_stores: b.total_stores,
      active_dec: b.active_dec,
      dec_norm_avg_sd: b.dec_norm_sd > 0 ? Math.round(b.dec_norm_net / b.dec_norm_sd) : null,
      rev30: r2(b.rev30),
      gross30: r2(b.gross30),
      gm_pct: r2(gmPct),
      promo30: r2(b.promo30),
      promo_pct: b.rev30 > 0 ? r2((b.promo30 / b.rev30) * 100) : null,
      net30_book: r2(b.net30_book),
      net30_margin: b.rev30 > 0 ? r2((b.net30_book / b.rev30) * 100) : null,
      susp_fixed_count: b.susp_fixed_count,
      adj_net30_est: r2(b.net30_book - b.fixed_gap_30d),
      loss_count: b.loss_count,
      main_ch_pct: b.port_rev > 0 ? r1((b.port_main / b.port_rev) * 100) : null,
      low_gm_ch_pct: b.port_rev > 0 ? r1((b.port_low / b.port_rev) * 100) : null,
      port_unit_gross: b.port_ord > 0 ? r2(b.port_gross / b.port_ord) : null,
      avg_score: b.scN > 0 ? r2(b.scSum / b.scN) : null,
    };
  });
  const directRow = ownerRawList.find((x) => x.owner === "直营店");
  const directGm = directRow ? directRow.gm_pct : null;
  const directLow = directRow ? directRow.low_gm_ch_pct : null;
  const owner_benchmark = ownerRawList
    .map((x) => ({
      ...x,
      gm_gap_pp: directGm != null && x.gm_pct != null ? r2(x.gm_pct - directGm) : null,
      low_gm_gap_pp: directLow != null && x.low_gm_ch_pct != null ? r1(x.low_gm_ch_pct - directLow) : null,
      monthly_gm_upside:
        directGm != null && x.gm_pct != null && x.rev30 > 0
          ? r2((x.rev30 * Math.max(0, directGm - x.gm_pct)) / 100)
          : 0,
    }))
    .sort((a, b) => {
      const ia = ownerOrder.indexOf(a.owner);
      const ib = ownerOrder.indexOf(b.owner);
      return (ia < 0 ? 99 : ia) - (ib < 0 ? 99 : ib);
    });

  // ---------- 5. solstice_review (冬至 12-22 大考复盘) ----------
  const decNormDailyRev = decNormDaySet.size > 0 ? decNormTotalRev / decNormDaySet.size : 0;
  const decNormAov = decNormTotalOrd > 0 ? decNormTotalRev / decNormTotalOrd : 0;
  const solsticeAov = solsticeOrd > 0 ? solsticeRev / solsticeOrd : 0;

  const subchDaily = (d.deep && d.deep.subch_daily) || { chs: [], rows: [] };
  const subchNormRows = (subchDaily.rows || []).filter((r) => r[0] >= "2026-12-01" && r[0] <= "2026-12-21");
  const subchSpikeRow = (subchDaily.rows || []).find((r) => r[0] === "2026-12-22");
  const channel_surge = (subchDaily.chs || []).map((c, ci) => {
    let nRev = 0, nGross = 0, nDays = 0;
    for (const sr of subchNormRows) {
      const rv = Number(sr[1][ci]) || 0;
      const gv = Number(sr[3][ci]) || 0;
      nRev += rv; nGross += gv; nDays++;
    }
    const normalDaily = nDays > 0 ? nRev / nDays : 0;
    const spikeR = subchSpikeRow ? Number(subchSpikeRow[1][ci]) || 0 : 0;
    const spikeG = subchSpikeRow ? Number(subchSpikeRow[3][ci]) || 0 : 0;
    return {
      plat: c.plat,
      ch: c.ch,
      normal_daily_rev: r2(normalDaily),
      spike_rev: r2(spikeR),
      mult: normalDaily > 0 ? r2(spikeR / normalDaily) : null,
      normal_gm_pct: nRev > 0 ? r1((nGross / nRev) * 100) : null,
      spike_gm_pct: spikeR > 0 ? r1((spikeG / spikeR) * 100) : null,
    };
  });

  const surgeList = [];
  for (const [sname, sp] of stDecSpike.entries()) {
    const nb = stDecNorm.get(sname);
    const baseDay = nb && nb.days.size > 0 ? nb.net / nb.days.size : 0;
    if (baseDay < 200) continue;
    const stMeta = stByName.get(sname);
    surgeList.push({
      name: sname,
      city: stMeta ? stMeta.city : "未标注",
      owner: stMeta ? stMeta.owner : "未分配",
      spike_rev: r2(sp.net),
      spike_ord: sp.ord,
      base_daily_rev: r2(baseDay),
      mult: r2(sp.net / baseDay),
    });
  }
  const top_surge = [...surgeList].sort((a, b) => b.mult - a.mult).slice(0, 8);
  const capacity_capped = [...surgeList]
    .filter((x) => x.base_daily_rev >= 2500)
    .sort((a, b) => a.mult - b.mult)
    .slice(0, 8);

  const solstice_review = {
    date: "2026-12-22",
    rev: r2(solsticeRev),
    ord: solsticeOrd,
    aov: r2(solsticeAov),
    dec_norm_daily_rev: r2(decNormDailyRev),
    dec_norm_aov: r2(decNormAov),
    rev_mult: decNormDailyRev > 0 ? r2(solsticeRev / decNormDailyRev) : null,
    aov_lift_pct: decNormAov > 0 ? r1(((solsticeAov - decNormAov) / decNormAov) * 100) : null,
    channel_surge,
    top_surge,
    capacity_capped,
  };

  // ---------- 6. dow_rhythm (星期节律指数，归一化活跃店数) ----------
  const dayAgg = new Map();
  for (const r of rows) {
    const dt = dates[r[0]];
    if (!dt || spikeDates.has(dt)) continue;
    const b = dayAgg.get(dt) || { net: 0, ord: 0, stores: new Set() };
    b.net += Number(r[3]) || 0;
    b.ord += Number(r[6]) || 0;
    if ((Number(r[3]) || 0) > 0 || (Number(r[6]) || 0) > 0) b.stores.add(r[1]);
    dayAgg.set(dt, b);
  }
  const dowNames = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"];
  const dowBuckets = Array.from({ length: 7 }, () => ({ netSum: 0, ordSum: 0, days: 0 }));
  for (const [dt, b] of dayAgg.entries()) {
    const active = b.stores.size;
    if (active <= 0) continue;
    const w = new Date(`${dt}T00:00:00Z`).getUTCDay();
    dowBuckets[w].netSum += b.net / active;
    dowBuckets[w].ordSum += b.ord / active;
    dowBuckets[w].days++;
  }
  const dowMeans = dowBuckets.map((x) => (x.days > 0 ? x.netSum / x.days : 0));
  const overallMean = dowMeans.reduce((a, b) => a + b, 0) / 7 || 1;
  // Display Mon..Sun order: [1,2,3,4,5,6,0]
  const dow_rhythm = [1, 2, 3, 4, 5, 6, 0].map((wi) => {
    const b = dowBuckets[wi];
    const avgNet = b.days > 0 ? b.netSum / b.days : 0;
    const avgOrd = b.days > 0 ? b.ordSum / b.days : 0;
    return {
      dow: wi,
      label: dowNames[wi],
      days: b.days,
      avg_per_store_day: r1(avgNet),
      avg_ord_per_store_day: r1(avgOrd),
      index: r1((avgNet / overallMean) * 100),
    };
  });

  // ---------- 7. store_deep (门店深度画像字典) ----------
  const funnelMap = new Map(((d.deep && d.deep.funnel_stores) || []).map((x) => [x.name, x]));
  const cohortLabelMap = { oct: "10月老店", nov: "11月新店", dec: "12月新店", inactive: "待开业/短活" };
  const store_deep = {};
  for (const s of stores) {
    const ps = portStatByStore.get(s.name);
    const fn = funnelMap.get(s.name);
    const sp = stDecSpike.get(s.name);
    const nb = stDecNorm.get(s.name);
    const baseDay = nb && nb.days.size > 0 ? nb.net / nb.days.size : 0;
    const mf = missingFixedMap.get(s.name);
    store_deep[s.name] = {
      cohort: cohortLabelMap[cohortOf(s)] || "—",
      low_gm_pct: ps && ps.rev > 0 ? r1((ps.low / ps.rev) * 100) : null,
      main_pct: ps && ps.rev > 0 ? r1((ps.main / ps.rev) * 100) : null,
      port_gm_pct: ps && ps.rev > 0 ? r1((ps.gross / ps.rev) * 100) : null,
      port_unit_gross: ps && ps.ord > 0 ? r2(ps.gross / ps.ord) : null,
      e2v: fn && fn.e2v != null ? r2(fn.e2v) : null,
      v2o: fn && fn.v2o != null ? r2(fn.v2o) : null,
      breakpoint: fn ? (fn.breakpoint || null) : null,
      lag_pct: fn && fn.lagPct != null ? r1(fn.lagPct) : null,
      solstice_rev: sp ? r2(sp.net) : null,
      solstice_ord: sp ? sp.ord : null,
      solstice_mult: sp && baseDay >= 100 ? r2(sp.net / baseDay) : null,
      fixed_gap_30d: mf ? mf.gap_30d : null,
      adj_net_30d: mf ? mf.adj_net_30d : null,
    };
  }

  // ---------- 8. data_anomalies_v7 (深度口径异常自动检出) ----------
  const decPromo = promoDaily.filter((r) => String(r[0]).startsWith("2026-12"));
  const mtNormalRatios = decPromo
    .filter((r) => r[0] >= "2026-12-17" && r[0] <= "2026-12-25" && (Number(r[2]) || 0) > 5000)
    .map((r) => (Number(r[1]) || 0) / Number(r[2]));
  const mtBaselineRatio = mtNormalRatios.length ? median(mtNormalRatios) : 0.059;
  const mtLowDays = decPromo.filter((r) => (Number(r[2]) || 0) > 5000 && (Number(r[1]) || 0) / Number(r[2]) < 0.01);
  const mtLowAvgRatio = mtLowDays.length
    ? mtLowDays.reduce((a, r) => a + (Number(r[1]) || 0) / Number(r[2]), 0) / mtLowDays.length
    : null;
  const mtEstMissing = mtLowDays.reduce((a, r) => a + Math.max(0, Number(r[2]) * mtBaselineRatio - (Number(r[1]) || 0)), 0);

  const tbNormalRatios = decPromo
    .filter((r) => r[0] >= "2026-12-09" && r[0] <= "2026-12-25" && (Number(r[4]) || 0) > 5000)
    .map((r) => (Number(r[3]) || 0) / Number(r[4]));
  const tbBaselineRatio = tbNormalRatios.length ? median(tbNormalRatios) : 0.055;
  const tbHighDays = decPromo.filter((r) => (Number(r[4]) || 0) > 5000 && (Number(r[3]) || 0) / Number(r[4]) > 0.20);
  const tbHighAvgRatio = tbHighDays.length
    ? tbHighDays.reduce((a, r) => a + (Number(r[3]) || 0) / Number(r[4]), 0) / tbHighDays.length
    : null;
  const tbEstExcess = tbHighDays.reduce((a, r) => a + Math.max(0, (Number(r[3]) || 0) - Number(r[4]) * tbBaselineRatio), 0);

  // JD sub-channel zeros
  const jdNetByDate = new Map();
  for (const r of rows) {
    if (r[2] !== 2) continue;
    const dt = dates[r[0]];
    jdNetByDate.set(dt, (jdNetByDate.get(dt) || 0) + (Number(r[3]) || 0));
  }
  const subchJdZeroDates = [];
  let affectedJdRev = 0;
  for (const sr of subchDaily.rows || []) {
    const dt = sr[0];
    const jdSubSum = (Number(sr[1][6]) || 0) + (Number(sr[1][7]) || 0);
    const jdDayNet = jdNetByDate.get(dt) || 0;
    if (jdSubSum === 0 && jdDayNet > 1000) {
      subchJdZeroDates.push(dt);
      affectedJdRev += jdDayNet;
    }
  }

  // Unmapped port stores
  const unmapped_port_stores = [];
  for (const [sname, ports] of Object.entries(storePortsObj)) {
    if (stByName.has(sname)) continue;
    let rev = 0, ord = 0;
    for (const p of ports) { rev += Number(p.rev) || 0; ord += Number(p.ord) || 0; }
    if (rev > 0 || ord > 0) unmapped_port_stores.push({ name: sname, rev: r2(rev), ord });
  }
  unmapped_port_stores.sort((a, b) => b.rev - a.rev);

  const fmtRange = (arr) => {
    if (!arr.length) return "—";
    const sorted = [...new Set(arr)].sort();
    const groups = [];
    let start = sorted[0], prev = sorted[0];
    const nextDay = (s) => {
      const dt = new Date(`${s}T00:00:00Z`);
      dt.setUTCDate(dt.getUTCDate() + 1);
      return dt.toISOString().slice(0, 10);
    };
    for (let i = 1; i < sorted.length; i++) {
      if (sorted[i] === nextDay(prev)) { prev = sorted[i]; }
      else { groups.push(start === prev ? start : `${start}~${prev}`); start = prev = sorted[i]; }
    }
    groups.push(start === prev ? start : `${start}~${prev}`);
    return groups.join("、");
  };
  const decMtSumS = decPromo.reduce((a, r) => a + (Number(r[1]) || 0), 0);
  const decMtSumN = decPromo.reduce((a, r) => a + (Number(r[2]) || 0), 0);
  const decMtRatio = decMtSumN > 0 ? decMtSumS / decMtSumN : null;
  const promo_mt_partial_month =
    decMtRatio != null && decMtRatio < 0.045
      ? {
          detected: true,
          spend: r2(decMtSumS),
          net: r2(decMtSumN),
          ratio: r4(decMtRatio),
          covered_note: "当前权威源仅含 2026-12-01~2026-12-13（¥39,970.17）；美团后台「账户流水」已改版为 4-sheet 无「推广费流水」格式，12-14~12-26 待从美团推广后台补导",
        }
      : { detected: false, spend: r2(decMtSumS), net: r2(decMtSumN), ratio: r4(decMtRatio), covered_note: "" };

  const data_anomalies_v7 = {
    promo_mt_low: {
      count: mtLowDays.length,
      dates_range: fmtRange(mtLowDays.map((r) => r[0])),
      avg_ratio: r4(mtLowAvgRatio),
      baseline_ratio: r4(mtBaselineRatio),
      est_missing_spend: r2(mtEstMissing),
    },
    promo_mt_partial_month,
    promo_tb_high: {
      count: tbHighDays.length,
      dates_range: fmtRange(tbHighDays.map((r) => r[0])),
      avg_ratio: r4(tbHighAvgRatio),
      baseline_ratio: r4(tbBaselineRatio),
      est_excess_spend: r2(tbEstExcess),
    },
    subch_jd_zero: {
      count: subchJdZeroDates.length,
      dates: subchJdZeroDates,
      dates_range: fmtRange(subchJdZeroDates),
      affected_jd_rev: r2(affectedJdRev),
    },
    unmapped_port_stores,
  };

  // ---------- 9. sentiment_lab (V7.0 口碑/食安/履约情绪深度诊断) ----------
  const scoreKeys = d.score_keys || [];
  const skIdx = new Map(scoreKeys.map((k, i) => [k, i]));
  const periodOf = (dt) => {
    if (dt < "2026-11-01") return "10月";
    if (dt < "2026-12-01") return "11月";
    if (dt < "2026-12-22") return "12月冬至前";
    return "12月冬至后";
  };
  const trackedKeys = [
    "meituan_exp_score", "product_quality_score", "service_exp_score",
    "food_safety_neg_feedback_rate", "msg_reply_rate",
    "taobao_shop_score", "tb_good_rate_30", "tb_bad_rate_30",
    "tb_quality_rate_30", "tb_bad_reply_rate_30",
  ];
  const pctKeys = new Set([
    "food_safety_neg_feedback_rate", "msg_reply_rate",
    "tb_good_rate_30", "tb_bad_rate_30", "tb_quality_rate_30", "tb_bad_reply_rate_30",
  ]);
  const perOrder = ["10月", "11月", "12月冬至前", "12月冬至后"];
  const perAcc = new Map(perOrder.map((p) => [p, new Map(trackedKeys.map((k) => [k, [0, 0]]))]));
  const dayScAcc = new Map();

  for (const ex of dailyExt) {
    const dt = dates[ex[0]];
    if (!dt) continue;
    const sc = ex[10] || {};
    const pk = periodOf(dt);
    const pBucket = perAcc.get(pk);
    let dBucket = dayScAcc.get(dt);
    if (!dBucket) { dBucket = {}; dayScAcc.set(dt, dBucket); }
    for (const [kStr, pair] of Object.entries(sc)) {
      const kName = scoreKeys[Number(kStr)];
      if (!kName || !Array.isArray(pair) || !pair[1]) continue;
      if (pBucket && pBucket.has(kName)) {
        const cur = pBucket.get(kName);
        cur[0] += Number(pair[0]) || 0;
        cur[1] += Number(pair[1]) || 0;
      }
      if (["meituan_exp_score", "taobao_shop_score", "food_safety_neg_feedback_rate", "tb_bad_rate_30", "tb_quality_rate_30"].includes(kName)) {
        const curD = dBucket[kName] || [0, 0];
        curD[0] += Number(pair[0]) || 0;
        curD[1] += Number(pair[1]) || 0;
        dBucket[kName] = curD;
      }
    }
  }

  const period_compare = perOrder.map((p) => {
    const pBucket = perAcc.get(p);
    const rec = { period: p };
    for (const k of trackedKeys) {
      const [sum, cnt] = pBucket.get(k);
      if (!cnt) rec[k] = null;
      else rec[k] = pctKeys.has(k) ? r2((sum / cnt) * 100) : r2(sum / cnt);
    }
    return rec;
  });

  const preRec = period_compare.find((x) => x.period === "12月冬至前") || {};
  const postRec = period_compare.find((x) => x.period === "12月冬至后") || {};
  const solstice_delta = {};
  for (const k of trackedKeys) {
    solstice_delta[k] = preRec[k] != null && postRec[k] != null ? r2(postRec[k] - preRec[k]) : null;
  }

  const avgOf = (b, k, scale = 1) => (b && b[k] && b[k][1] > 0 ? r2((b[k][0] / b[k][1]) * scale) : null);
  const daily_trend = dates.map((dt) => {
    const b = dayScAcc.get(dt);
    return [
      dt,
      avgOf(b, "meituan_exp_score", 1),
      avgOf(b, "taobao_shop_score", 1),
      avgOf(b, "food_safety_neg_feedback_rate", 100),
      avgOf(b, "tb_bad_rate_30", 100),
      avgOf(b, "tb_quality_rate_30", 100),
    ];
  });

  // Per-store Dec pre/post sentiment & customer mix
  const stPre = new Map(), stPost = new Map();
  for (const r of rows) {
    const dt = dates[r[0]];
    if (!dt || !dt.startsWith("2026-12")) continue;
    const isPre = dt < "2026-12-22";
    const map = isPre ? stPre : stPost;
    const b = map.get(r[1]) || { mt: [], tb: [], net: 0, ord: 0, ref: 0, newc: 0, repc: 0, days: new Set() };
    b.net += Number(r[3]) || 0;
    b.ord += Number(r[6]) || 0;
    if (r[7] != null) b.ref += Number(r[7]) || 0;
    b.newc += Number(r[10]) || 0;
    b.repc += Number(r[11]) || 0;
    if ((Number(r[3]) || 0) > 0 || (Number(r[6]) || 0) > 0) b.days.add(r[0]);
    if (r[13] != null) {
      if (r[2] === 0) b.mt.push(Number(r[13]));
      else if (r[2] === 1) b.tb.push(Number(r[13]));
    }
    map.set(r[1], b);
  }
  const mean = (arr) => (arr && arr.length ? arr.reduce((a, b) => a + b, 0) / arr.length : null);
  const storeExp = d.store_exp || {};
  const opsByStore = (d.raw_audit && d.raw_audit.ops_health && d.raw_audit.ops_health.by_store) || {};

  const storeDecStats = [];
  const solsticeCrashList = [];
  const healthList = [];

  for (const s of stores) {
    const pre = stPre.get(s.i) || { mt: [], tb: [], net: 0, ord: 0, ref: 0, newc: 0, repc: 0, days: new Set() };
    const post = stPost.get(s.i) || { mt: [], tb: [], net: 0, ord: 0, ref: 0, newc: 0, repc: 0, days: new Set() };
    const allDays = new Set([...pre.days, ...post.days]).size;
    const totNet = pre.net + post.net;
    const totCust = pre.newc + pre.repc + post.newc + post.repc;
    const repShare = totCust > 0 ? ((pre.repc + post.repc) / totCust) * 100 : null;
    const se = storeExp[String(s.i)] || {};
    const ec = econMap.get(s.name) || {};
    const oh = opsByStore[s.name] || {};

    const mtPre = mean(pre.mt), mtPost = mean(post.mt);
    const tbPre = mean(pre.tb), tbPost = mean(post.tb);
    const mtDrop = mtPre != null && mtPost != null ? mtPost - mtPre : null;

    if (mtDrop != null && mtDrop < 0) {
      solsticeCrashList.push({
        name: s.name,
        owner: s.owner || "未分配",
        city: s.city || "未标注",
        mt_pre: r2(mtPre),
        mt_post: r2(mtPost),
        mt_drop: r2(mtDrop),
        tb_pre: r2(tbPre),
        tb_post: r2(tbPost),
        post_ref: post.ref,
        post_ord: post.ord,
      });
    }

    if (allDays >= 10 && se.mtScore != null) {
      storeDecStats.push({
        name: s.name,
        mtScore: Number(se.mtScore),
        fsRatePct: se.fsRate != null ? Number(se.fsRate) * 100 : null,
        avgDay: totNet / allDays,
        repSharePct: repShare,
        unitNet: ec.unitNet != null ? Number(ec.unitNet) : null,
      });
    }

    if (allDays >= 5) {
      let score = 100;
      const mtSc = se.mtScore != null ? Number(se.mtScore) : null;
      const tbSc = se.tbScore != null ? Number(se.tbScore) : null;
      const fsR = se.fsRate != null ? Number(se.fsRate) : 0;
      const tbBad = se.tbBadRate != null ? Number(se.tbBadRate) : 0;
      const closeH = (Number(oh.tb_close_min) || 0) / 60;
      const toRate = Number(oh.tb_timeout_rate) || 0;
      const merCancel = (Number(oh.mt_mer_cancel) || 0) + (Number(oh.tb_mer_cancel) || 0);
      const jdOntime = oh.jd_ontime != null ? Number(oh.jd_ontime) : null;

      if (mtSc != null && mtSc < 4.75) score -= Math.min(25, (4.75 - mtSc) * 45);
      if (tbSc != null && tbSc < 4.75) score -= Math.min(20, (4.75 - tbSc) * 35);
      score -= Math.min(20, fsR * 250);
      score -= Math.min(15, tbBad * 300);
      score -= Math.min(15, closeH * 0.25);
      score -= Math.min(15, toRate * 40);
      score -= Math.min(12, merCancel * 0.15);
      if (jdOntime != null && (Number(oh.jd_ord) || 0) >= 20 && jdOntime < 90) score -= Math.min(15, (90 - jdOntime) * 0.4);
      score = Math.max(0, Math.min(100, score));

      const hs = r1(score);
      if (mtSc != null || tbSc != null) {
        healthList.push({
          name: s.name,
          owner: s.owner || "未分配",
          city: s.city || "未标注",
          health_score: hs,
          mt_score: r2(mtSc),
          tb_score: r2(tbSc),
          fs_rate_pct: se.fsRate != null ? r2(fsR * 100) : null,
          tb_bad_pct: se.tbBadRate != null ? r2(tbBad * 100) : null,
          close_h: r1(closeH),
          timeout_pct: r1(toRate * 100),
          mer_cancel: merCancel,
          jd_ontime: (Number(oh.jd_ord) || 0) >= 20 && jdOntime != null ? r1(jdOntime) : null,
          mt_drop: r2(mtDrop),
        });
      }

      if (store_deep[s.name]) {
        store_deep[s.name].health_score = (mtSc != null || tbSc != null) ? hs : null;
        store_deep[s.name].solstice_mt_drop = r2(mtDrop);
      }
    }
  }

  storeDecStats.sort((a, b) => b.mtScore - a.mtScore);
  const tSize = Math.floor(storeDecStats.length / 3);
  const tierGroups = [
    ["高口碑 Top 1/3", storeDecStats.slice(0, tSize)],
    ["中口碑 Mid 1/3", storeDecStats.slice(tSize, tSize * 2)],
    ["低口碑 Bot 1/3", storeDecStats.slice(tSize * 2)],
  ];
  const tiers_profit_corr = tierGroups.map(([label, arr]) => ({
    label,
    count: arr.length,
    avg_mt_score: r2(mean(arr.map((x) => x.mtScore))),
    avg_day_rev: r1(mean(arr.map((x) => x.avgDay))),
    avg_rep_share_pct: r1(mean(arr.filter((x) => x.repSharePct != null).map((x) => x.repSharePct))),
    avg_fs_rate_pct: r2(mean(arr.filter((x) => x.fsRatePct != null).map((x) => x.fsRatePct))),
    avg_unit_net: r2(mean(arr.filter((x) => x.unitNet != null).map((x) => x.unitNet))),
  }));

  solsticeCrashList.sort((a, b) => a.mt_drop - b.mt_drop);
  healthList.sort((a, b) => a.health_score - b.health_score);

  const sentiment_lab = {
    period_compare,
    solstice_delta,
    daily_trend,
    tiers_profit_corr,
    solstice_crash_top: solsticeCrashList.slice(0, 12),
    store_health: {
      avg_score: r1(mean(healthList.map((x) => x.health_score))),
      risk_count: healthList.filter((x) => x.health_score < 65).length,
      worst_12: healthList.slice(0, 12),
      best_8: [...healthList].sort((a, b) => b.health_score - a.health_score).slice(0, 8),
    },
  };

  // ---------- 10. promo_roi_v7 (V7.0 校准后三平台推广 ROI & 风控) ----------
  const dec_daily_ratios = decPromo.map((r, i) => {
    const dt = r[0];
    const mtS = Number(r[1]) || 0, mtN = Number(r[2]) || 0;
    const tbS = Number(r[3]) || 0, tbN = Number(r[4]) || 0;
    const jdS = Number(r[5]) || 0, jdN = Number(r[6]) || 0;
    const win = decPromo.slice(Math.max(0, i - 6), i + 1);
    const wMtS = win.reduce((a, x) => a + (Number(x[1]) || 0), 0);
    const wMtN = win.reduce((a, x) => a + (Number(x[2]) || 0), 0);
    return [
      dt,
      mtN > 0 ? r2((mtS / mtN) * 100) : null,
      wMtN > 0 ? r2((wMtS / wMtN) * 100) : null,
      tbN > 0 ? r2((tbS / tbN) * 100) : null,
      jdN > 0 ? r2((jdS / jdN) * 100) : null,
      r2(mtS), r2(tbS), r2(jdS),
    ];
  });

  const d22 = decPromo.find((r) => r[0] === "2026-12-22");
  const d23 = decPromo.find((r) => r[0] === "2026-12-23");
  const t1MtS = (Number(d22?.[1]) || 0) + (Number(d23?.[1]) || 0);
  const t1MtN = (Number(d22?.[2]) || 0) + (Number(d23?.[2]) || 0);
  const solstice_mt_t1 = {
    d22_spend: r2(Number(d22?.[1]) || 0),
    d22_net: r2(Number(d22?.[2]) || 0),
    d23_spend: r2(Number(d23?.[1]) || 0),
    d23_net: r2(Number(d23?.[2]) || 0),
    combined_spend: r2(t1MtS),
    combined_net: r2(t1MtN),
    combined_ratio_pct: t1MtN > 0 ? r2((t1MtS / t1MtN) * 100) : null,
  };

  const tbBal = (d.raw_audit && d.raw_audit.promo_deep && d.raw_audit.promo_deep.tb_balance) || {};
  const tb_surge_and_runway = {
    surge_dates: data_anomalies_v7.promo_tb_high.dates_range,
    surge_days: data_anomalies_v7.promo_tb_high.count,
    surge_avg_pct: data_anomalies_v7.promo_tb_high.avg_ratio != null ? r2(data_anomalies_v7.promo_tb_high.avg_ratio * 100) : null,
    baseline_pct: data_anomalies_v7.promo_tb_high.baseline_ratio != null ? r2(data_anomalies_v7.promo_tb_high.baseline_ratio * 100) : null,
    excess_spend: r2(data_anomalies_v7.promo_tb_high.est_excess_spend || 0),
    total_balance: r2(Number(tbBal.total_balance) || 0),
    zero_count: Number(tbBal.zero_count) || 0,
    low_runway_count: Number(tbBal.low_runway_count) || 0,
    zero_or_low_alerts: (tbBal.alerts || []).slice(0, 8).map((a) => ({
      name: a.name,
      balance: r2(Number(a.balance) || 0),
      daily_spend: r2(Number(a.daily_spend) || 0),
      runway_days: r1(Number(a.runway_days) || 0),
    })),
  };

  const promoStores = (d.promo && d.promo.stores) || [];
  const high_burn_stores = [];
  const scale_candidates = [];
  for (const ps of promoStores) {
    const ec = econMap.get(ps.name);
    const stMeta = stByName.get(ps.name);
    if (!ec || !stMeta) continue;
    const se = storeExp[String(stMeta.i)] || {};
    const ratio = ps.ratio != null ? Number(ps.ratio) : null;
    const spend = Number(ps.spend) || 0;
    const unitNet = Number(ec.unitNet) || 0;
    const net = Number(ec.net) || 0;
    const mtSc = se.mtScore != null ? Number(se.mtScore) : null;
    if (spend >= 3000 && ratio != null && ratio >= 0.115 && ratio <= 0.50 && (unitNet < 1.2 || net < 0)) {
      high_burn_stores.push({
        name: ps.name,
        owner: stMeta.owner || "未分配",
        spend: r2(spend),
        ratio_pct: r2(ratio * 100),
        unit_net: r2(unitNet),
        net: r2(net),
        mt_score: r2(mtSc),
      });
    }
    if (ratio != null && ratio <= 0.095 && unitNet >= 2.2 && (mtSc != null && mtSc >= 4.55) && spend >= 500) {
      scale_candidates.push({
        name: ps.name,
        owner: stMeta.owner || "未分配",
        spend: r2(spend),
        ratio_pct: r2(ratio * 100),
        unit_net: r2(unitNet),
        net: r2(net),
        mt_score: r2(mtSc),
      });
    }
  }
  high_burn_stores.sort((a, b) => b.ratio_pct - a.ratio_pct);
  scale_candidates.sort((a, b) => b.unit_net - a.unit_net);

  const promo_roi_v7 = {
    mt_dec_caliber: (d.promo && d.promo.mt_dec_caliber) || null,
    dec_daily_ratios,
    solstice_mt_t1,
    tb_surge_and_runway,
    high_burn_stores: high_burn_stores.slice(0, 10),
    scale_candidates: scale_candidates.slice(0, 10),
  };

  // ---------- 11. action_playbook (V7.0 P0/P1/P2 止血与增利作战台) ----------
  const ohSum = (d.raw_audit && d.raw_audit.ops_health && d.raw_audit.ops_health.summary) || {};
  const ohTopClose = (d.raw_audit && d.raw_audit.ops_health && d.raw_audit.ops_health.top_close) || [];
  const ohTopCancel = (d.raw_audit && d.raw_audit.ops_health && d.raw_audit.ops_health.top_mer_cancel) || [];
  const ohTopJd = (d.raw_audit && d.raw_audit.ops_health && d.raw_audit.ops_health.top_jd_risk) || [];
  const mtDecRatioPct = decMtSumN > 0 ? r2((decMtSumS / decMtSumN) * 100) : null;
  const fsPre = preRec.food_safety_neg_feedback_rate;
  const fsPost = postRec.food_safety_neg_feedback_rate;
  const insMonthlyEst = r2((Number(hf.insurance_total) || 0) * (30 / Math.max(1, m12Days)));
  const topBotNet = tiers_profit_corr[2]?.avg_unit_net;
  const topHighNet = tiers_profit_corr[0]?.avg_unit_net;

  const action_playbook = [
    {
      priority: "P0",
      tag: "口碑与食安",
      title: "冬至后食安负反馈翻倍急救",
      metric_badge: `${fsPre ?? "—"}% → ${fsPost ?? "—"}%`,
      est_monthly_gain_yuan: null,
      summary: `12-22后美团食安负反馈率翻倍、服务体验分下降 ${solstice_delta.service_exp_score ?? "—"} 分；高低口碑门店单均净利相差 ${topHighNet != null && topBotNet != null ? `¥${(topHighNet - topBotNet).toFixed(2)}/单` : "显著"}。`,
      steps: [
        "督导 48h 内复盘冬至高峰异物/未熟/漏餐差评，强化封口贴与出餐复核 SOP",
        "对滑坡 Top 店实行 7 天日检，食安率降回 2.5% 以下前控制爆量活动",
      ],
      targets: solsticeCrashList.slice(0, 4).map((x) => ({ name: x.name, note: `美团${x.mt_drop}` })),
    },
    {
      priority: "P0",
      tag: "推广风控",
      title: "淘宝 12-26~27 异常暴烧 & 断流止血",
      metric_badge: `费率 ${tb_surge_and_runway.surge_avg_pct ?? "—"}% · ${tb_surge_and_runway.zero_count}店零余额`,
      est_monthly_gain_yuan: r2((tb_surge_and_runway.excess_spend || 0) * 6),
      summary: `淘宝连续2日推广费率冲高至 ${tb_surge_and_runway.surge_avg_pct}%（超基准约 ¥${Math.round(tb_surge_and_runway.excess_spend)}），同时 ${tb_surge_and_runway.zero_count} 店零余额停投、${tb_surge_and_runway.low_runway_count} 店续航不足。`,
      steps: [
        "立即核查单日消耗翻倍计划的出价上限与智能托管开关，锁死日预算封顶 ≤13%",
        "优先给高毛利零余额老店小额补充（≥¥500/店），停掉低效烧钱计划",
      ],
      targets: (tb_surge_and_runway.zero_or_low_alerts || []).slice(0, 4).map((x) => ({ name: x.name, note: `余¥${Math.round(x.balance)}` })),
    },
    {
      priority: "P0",
      tag: "履约堵漏",
      title: "异常闭店、缺货与商责取消专项治理",
      metric_badge: `闭店 ${Math.round(Number(ohSum.tb_abnormal_close_h) || 0)}h · 缺货 ${ohSum.tb_stockout_items || 0}次`,
      est_monthly_gain_yuan: r2((Number(ohSum.tb_abnormal_close_h) || 0) * 35),
      summary: `淘宝累计异常闭店 ${r1(Number(ohSum.tb_abnormal_close_h) || 0)}h、商责取消 ${((Number(ohSum.mt_mer_cancel) || 0) + (Number(ohSum.tb_mer_cancel) || 0))} 单、缺货 ${ohSum.tb_stockout_items || 0} 次，直接损失自然流与权重。`,
      steps: [
        "建立异常闭店 >30min 自动告警，高峰备货按周六指数 115 提前锁量防售罄",
        "排查商责取消 Top3 门店的自动接单/库存同步机制，周目标压降 50%",
      ],
      targets: [
        ...ohTopClose.slice(0, 2).map((x) => ({ name: x.name, note: `闭店${(x.tb_close_min / 60).toFixed(0)}h` })),
        ...ohTopCancel.slice(0, 2).map((x) => ({ name: x.name, note: `商责${x.total}单` })),
      ],
    },
    {
      priority: "P1",
      tag: "京东履约",
      title: "京东准时率拉升与隐性险种核查",
      metric_badge: `准时率 ${ohSum.jd_ontime_avg ?? "—"}% · 险种折月${(insMonthlyEst / 10000).toFixed(1)}万`,
      est_monthly_gain_yuan: r2(insMonthlyEst * 0.15),
      summary: `京东履约准时率均值仅 ${ohSum.jd_ontime_avg}%，三平台保险类隐性费折月约 ¥${Math.round(insMonthlyEst)}（京东食安险+准时保占大头）。`,
      steps: [
        "对准时率 <60% 门店优化出餐动线与出餐宝上报，评估准时保+投保必要性",
        "复核京东账单随单保险与活动叠加扣费，剔除无回报低效补贴",
      ],
      targets: ohTopJd.slice(0, 4).map((x) => ({ name: x.name, note: `准时${x.jd_ontime}%` })),
    },
    {
      priority: "P1",
      tag: "财务底账",
      title: "补齐缺失固成，锁定真亏损门店",
      metric_badge: `${pnl_bridge.susp_fixed_count}店缺固成 · 常态${(pnl_bridge.full_cost_net_normal / 10000).toFixed(1)}万`,
      est_monthly_gain_yuan: null,
      summary: `账面净利虽为正，但按正常店中位固成补齐 ${pnl_bridge.susp_fixed_count} 店缺口后，剔冬至常态全成本估算净利约 ¥${Math.round(pnl_bridge.full_cost_net_normal)}。`,
      steps: [
        "本周内在财务主表补录 22 家门店真实房租/水电/人工底数",
        "优先复盘补固成后转亏的门店，确认属爬坡期新店还是结构性亏损",
      ],
      targets: missingFixedStores.slice(0, 4).map((x) => ({ name: x.name, note: `缺口¥${Math.round(x.gap_30d)}/月` })),
    },
    {
      priority: "P2",
      tag: "预算再配置",
      title: "推广预算向高口碑高毛利店迁移",
      metric_badge: `美团推率 ${mtDecRatioPct ?? "—"}% · 贡献率领跑`,
      est_monthly_gain_yuan: r2(Math.max(0, (platform_pnl.dec_summary.find((x) => x.plat === "美团外卖")?.net_contrib_pct || 38.8) - (platform_pnl.dec_summary.find((x) => x.plat === "京东外卖")?.net_contrib_pct || 28.1)) * 1000),
      summary: `校准后美团12月推广费率 ${mtDecRatioPct}%、净贡献率领先淘宝/京东；建议把低效烧钱店预算迁移至高口碑高单均净利潜力店。`,
      steps: [
        "高烧低利店先控费率至 10% 以内，主抓套餐毛利与转化率",
        `向 ${scale_candidates.length} 家低推广高口碑潜力店分批加投 15%–25% 测 ROI`,
      ],
      targets: scale_candidates.slice(0, 4).map((x) => ({ name: x.name, note: `推${x.ratio_pct}%·单利¥${x.unit_net}` })),
    },
  ];

  const deep_analysis = {
    meta: {
      built_at: builtAtNow(),
      version: "v7.0-deep-sentiment",
      normal_days_count: normalDates.length,
      spike_dates: [...spikeDates],
    },
    pnl_bridge,
    platform_pnl,
    cohort_sssg,
    owner_benchmark,
    solstice_review,
    dow_rhythm,
    store_deep,
    data_anomalies_v7,
    sentiment_lab,
    promo_roi_v7,
    action_playbook,
  };

  assertNoNonFinite(deep_analysis);
  return deep_analysis;
}

function embedJsonIntoHtml(htmlPath, dataJsonStr) {
  const html = fs.readFileSync(htmlPath, "utf8");
  const START = "<!--DATA_START-->";
  const END = "<!--DATA_END-->";
  const i0 = html.indexOf(START);
  const i1 = html.indexOf(END);
  if (i0 < 0 || i1 < 0 || i1 <= i0) {
    throw new Error(`未在 ${htmlPath} 找到 ${START} ... ${END} 标记`);
  }
  const safeJson = dataJsonStr.replace(/<\/script/gi, "<\\/script");
  const replacement = `${START}<script id="xdb-data" type="application/json">${safeJson}</script>${END}`;
  const updated = html.slice(0, i0) + replacement + html.slice(i1 + END.length);
  fs.writeFileSync(htmlPath, updated, "utf8");
  return updated.length;
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  const raw = JSON.parse(fs.readFileSync(opts.json, "utf8"));
  const da = computeDeepAnalysis(raw);
  raw.deep_analysis = da;
  raw.meta = raw.meta || {};
  raw.meta.version = versionNow();
  raw.meta.deep_analysis_at = da.meta.built_at;

  const jsonStr = JSON.stringify(raw);
  if (/\bNaN\b|\bInfinity\b/.test(JSON.stringify(da))) {
    throw new Error("deep_analysis 检测到 NaN/Infinity");
  }
  fs.writeFileSync(opts.json, jsonStr, "utf8");
  console.log(`[DEEP] 已更新 ${opts.json} (${(jsonStr.length / 1024).toFixed(1)} KB, v=${raw.meta.version})`);

  if (opts.html) {
    const htmlLen = embedJsonIntoHtml(opts.html, jsonStr);
    console.log(`[DEEP] 已同步内嵌至 ${opts.html} (${(htmlLen / 1024).toFixed(1)} KB)`);
  }

  // 关键指标核验摘要
  const pb = da.pnl_bridge;
  console.log(`[DEEP] 12月真实净利校准: 账面 ${pb.reported_net} | 冬至贡献 -${pb.solstice_contrib_est} | 隐性非推广 -${pb.hidden_non_promo} | 补${pb.susp_fixed_count}店固成(26d) -${pb.missing_fixed_est_26d} => 含冬至全成本 ${pb.full_cost_net_incl_solstice} | 常态全成本 ${pb.full_cost_net_normal}`);
  console.log("[DEEP] 12月三平台贡献:", da.platform_pnl.dec_summary.map((x) => `${x.plat} 毛利${x.gm_pct}% 推${x.promo_pct}% 隐${x.hidden_non_promo} 净贡${x.net_contrib_after_hidden}(${x.net_contrib_pct}%)`).join(" | "));
  console.log("[DEEP] 10月老店同店:", da.cohort_sssg.oct_same_store_diag.map((x) => `${x.month}=${x.avg_sd}/店/天`).join(" -> "));
  console.log("[DEEP] 10月老店11->12分平台:", da.cohort_sssg.nov_vs_dec_by_plat.map((x) => `${x.plat} 实收${x.rev_delta_pct}% 曝光${x.exp_delta_pct}%`).join(" | "));
  console.log("[DEEP] 负责人标杆:", da.owner_benchmark.map((x) => `${x.owner} 日均${x.dec_norm_avg_sd} GM${x.gm_pct}% 低毛利${x.low_gm_ch_pct}% 缺固成${x.susp_fixed_count}`).join(" | "));
  console.log(`[DEEP] 冬至大考: ¥${da.solstice_review.rev} (${da.solstice_review.rev_mult}x, AOV ¥${da.solstice_review.aov}) | DOW峰=${da.dow_rhythm.find((x)=>x.dow===6)?.index} 谷=${da.dow_rhythm.find((x)=>x.dow===5)?.index}`);
  console.log(`[DEEP] 深度异常: MT低推广${da.data_anomalies_v7.promo_mt_low.count}天 TB高推广${da.data_anomalies_v7.promo_tb_high.count}天 JD子渠道缺${da.data_anomalies_v7.subch_jd_zero.count}天 未映射端口${da.data_anomalies_v7.unmapped_port_stores.length}家`);
  const sl = da.sentiment_lab, pr7 = da.promo_roi_v7;
  console.log(`[V7.0] 口碑情绪: 冬至前→后 食安 ${sl.period_compare[2]?.food_safety_neg_feedback_rate}%→${sl.period_compare[3]?.food_safety_neg_feedback_rate}% | 淘宝差评 ${sl.period_compare[2]?.tb_bad_rate_30}%→${sl.period_compare[3]?.tb_bad_rate_30}% | 健康均分 ${sl.store_health.avg_score} (${sl.store_health.risk_count}店<65分)`);
  console.log(`[V7.0] 推广ROI: 美团冬至T+1合并费率 ${pr7.solstice_mt_t1.combined_ratio_pct}% | 烧钱预警 ${pr7.high_burn_stores.length}店 | 加投潜力 ${pr7.scale_candidates.length}店 | 作战卡 ${da.action_playbook.length}条`);
}

main();
