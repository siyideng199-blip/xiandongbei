#!/usr/bin/env node
/**
 * 鲜东北 L7 逐笔订单毛利分片构建器（零依赖 Node ESM）
 *
 * 读取 WorkBuddy web/dist/{meituan,taobao,jd}_orders.js，按每 5 家门店一组切分为
 * xiandongbei-online/data/orders/ 下的按需懒加载 JSON 分片：
 *   - manifest.json      三平台元信息、渠道汇总、sc 矩阵与门店映射（含 canonical 短名）
 *   - pn_{mt,tb,jd}.json 各平台商品名称字典
 *   - {mt,tb,jd}_c*.json 逐笔订单分片（raw array: [di, rev, fee, cogs, qty, cust, cov%, items]）
 *
 * 用法：
 *   node build_orders_shards.mjs
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ONLINE_DIR = path.resolve(__dirname, "..", "..");
const WD_DIST = "D:\\软件\\workbuddy\\WorkBuddy工作文件\\2026-11-06-21-01-47（数据看板）\\品牌经营日看板\\web\\dist";
const OUT_DIR = path.join(ONLINE_DIR, "data", "orders");
const LATEST_JSON = path.join(ONLINE_DIR, "data", "latest.json");
const CHUNK_SIZE = 5;

const PLAT_DEFS = [
  { key: "mt", name: "美团外卖", file: "meituan_orders.js", src: "美团结算账单 + 订单商品" },
  { key: "tb", name: "淘宝闪购", file: "taobao_orders.js", src: "淘宝账单明细 + 订单下载" },
  { key: "jd", name: "京东外卖", file: "jd_orders.js", src: "京东秒送对账单 + 订单导出" },
];

// 显式别名兜底（仅用于确定无疑的平台店铺全称差异）
const MANUAL_ALIAS = new Map([
  ["上海九里亭", "上海九亭"],
  ["九里亭涞坊路", "上海九亭"],
  ["上海松江环城", "松江环城路"],
  ["临沂东鲁商业广场", "鲁商中心"],
  ["苏州平江万达", "苏州平江万达"],
  ["平江万达", "苏州平江万达"],
  ["东海花园", "合肥东海花园"],
  ["望亭", "苏州望亭"],
  ["栖霞区", "南京栖霞"],
  ["红星大都汇", "红星大都会"],
  ["吴江店第二平台", "吴江店第二平台"],
  ["常州武进", "常州武进东方路"],
  ["巴城景丰路", "昆山巴城"],
  ["江宁", "南京江宁"],
  ["震美路", "无锡滨湖"],
  ["滨湖", "无锡滨湖"],
  ["长兴路", "馆 静安"],
  ["静安", "馆 静安"],
  ["红油馄饨·烧粉·贵阳花溪", "贵阳花溪"],
  ["安徽芜湖", "-安徽芜湖"],
]);

function normCore(s) {
  return String(s || "")
    .replace(/（/g, "(")
    .replace(/）/g, ")")
    .replace(/^.*?饺子馆\s*\(?/, "")
    .replace(/^鲜东北\s*\(?/, "")
    .replace(/^饺来哒[·\s]*鲜汁水饺\s*\(?/, "")
    .replace(/\)$/g, "")
    .replace(/区店$/g, "")
    .replace(/店$/g, "")
    .replace(/[\s()·\-_]/g, "")
    .trim();
}

function matchCanon(rawName, canonNames, canonCoreMap) {
  const s = String(rawName || "").trim();
  if (!s) return null;
  if (canonNames.has(s)) return s;
  const inner = s.replace(/（/g, "(").replace(/）/g, ")");
  const m = inner.match(/\(([^)]+)\)/);
  const cand = m ? m[1].replace(/区店$/g, "").replace(/店$/g, "").trim() : "";
  if (cand && canonNames.has(cand)) return cand;
  if (cand && MANUAL_ALIAS.has(cand)) {
    const a = MANUAL_ALIAS.get(cand);
    if (canonNames.has(a)) return a;
  }
  const core = normCore(s);
  if (core && canonCoreMap.has(core)) return canonCoreMap.get(core);
  if (core && MANUAL_ALIAS.has(core)) {
    const a = MANUAL_ALIAS.get(core);
    if (canonNames.has(a)) return a;
  }
  // Substring containment (strictly require length >= 3 and unique best match)
  let best = null, bestLen = 0, tie = false;
  for (const cn of canonNames) {
    const cc = normCore(cn);
    if (cc.length < 2 || core.length < 2) continue;
    if (core.includes(cc) || cc.includes(core)) {
      const score = Math.min(cc.length, core.length);
      if (score > bestLen) { best = cn; bestLen = score; tie = false; }
      else if (score === bestLen && best !== cn) { tie = true; }
    }
  }
  if (!tie && best && bestLen >= 2) return best;
  return null;
}

function parseOrderJs(filePath) {
  const raw = fs.readFileSync(filePath, "utf8");
  const i0 = raw.indexOf("{");
  const i1 = raw.lastIndexOf("}");
  if (i0 < 0 || i1 <= i0) throw new Error(`Invalid JS object in ${filePath}`);
  return JSON.parse(raw.slice(i0, i1 + 1));
}

function builtAtNow() {
  try {
    return new Intl.DateTimeFormat("sv-SE", {
      timeZone: "Asia/Shanghai",
      year: "numeric", month: "2-digit", day: "2-digit",
      hour: "2-digit", minute: "2-digit", hour12: false,
    }).format(new Date()).replace("T", " ");
  } catch {
    return new Date().toISOString().slice(0, 16).replace("T", " ");
  }
}

function main() {
  const argv = process.argv.slice(2);
  let distDir = WD_DIST;
  for (let i = 0; i < argv.length; i++) {
    if ((argv[i] === "--dist-dir" || argv[i] === "--dist") && i + 1 < argv.length) {
      distDir = path.resolve(ONLINE_DIR, argv[i + 1]);
      i++;
    }
  }
  if (!fs.existsSync(distDir)) {
    const fallback = path.join(ONLINE_DIR, "raw_cache");
    if (fs.existsSync(fallback)) distDir = fallback;
  }
  console.log(`[SHARDS] 订单数据源目录: ${distDir}`);
  fs.mkdirSync(OUT_DIR, { recursive: true });
  // Remove stale shard files
  for (const fn of fs.readdirSync(OUT_DIR)) {
    if (/^(mt|tb|jd)_c\d+\.json$|^pn_(mt|tb|jd)\.json$|^manifest\.json$/.test(fn)) {
      fs.unlinkSync(path.join(OUT_DIR, fn));
    }
  }

  const latest = JSON.parse(fs.readFileSync(LATEST_JSON, "utf8"));
  const canonNames = new Set((latest.stores || []).map((s) => s.name));
  const canonCoreMap = new Map();
  for (const cn of canonNames) {
    const c = normCore(cn);
    if (c) canonCoreMap.set(c, cn);
  }

  const manifest = {
    schema: "xdb-orders-shards-v1",
    built_at: builtAtNow(),
    chunk_size: CHUNK_SIZE,
    plats: {},
  };

  // Canonical 8-port ordering for daily_ports.json
  const CANON_PORTS = [
    [0, "主站"], [0, "拼好饭"], [0, "神抢手"],
    [1, "主站"], [1, "超抢手"], [1, "爆品团"],
    [2, "主站"], [2, "包销"],
  ];
  const portIdxMap = new Map(CANON_PORTS.map(([pi, nm], i) => [`${pi}|${nm}`, i]));
  const portList = CANON_PORTS.map(([pi, nm]) => [pi, nm]);
  const dpAgg = new Map(); // "dt|sname|portI" -> [ord, rev, gross]
  let dpSrcOrders = 0, dpSrcRev = 0, dpSrcGross = 0;

  let totalFiles = 0;
  let totalOrdersAll = 0;

  for (const pd of PLAT_DEFS) {
    const srcPath = path.join(distDir, pd.file);
    if (!fs.existsSync(srcPath)) {
      throw new Error(`Missing source file: ${srcPath}`);
    }
    const obj = parseOrderJs(srcPath);
    const meta = obj.meta || {};
    const ch = obj.ch || [];
    const rawStores = obj.stores || [];
    const pn = obj.pn || [];
    const sc = obj.sc || [];
    const oMap = obj.o || {};

    // Write product dictionary
    const pnFile = `pn_${pd.key}.json`;
    const pnStr = JSON.stringify(pn);
    fs.writeFileSync(path.join(OUT_DIR, pnFile), pnStr, "utf8");
    totalFiles++;

    // Bucket stores into chunks of CHUNK_SIZE
    const chunkCount = Math.ceil(rawStores.length / CHUNK_SIZE);
    const chunks = Array.from({ length: chunkCount }, () => ({}));
    let matchedCount = 0;
    const unmatched = [];

    const storesMeta = rawStores.map((rawName, si) => {
      const canon = matchCanon(rawName, canonNames, canonCoreMap);
      if (canon) matchedCount++;
      else unmatched.push(rawName);
      return { si, name: rawName, canon, chunk: Math.floor(si / CHUNK_SIZE) };
    });

    // Compute exact upstream source totals from obj.o & obj.sc (verify lossless sharding!)
    let srcOrders = 0, srcRev = 0, srcCogs = 0, srcGross = 0;
    for (const rows of Object.values(oMap)) {
      for (const r of rows) {
        srcOrders += 1;
        const rev = Number(r[1]) || 0;
        const cogs = Number(r[3]) || 0;
        srcRev += rev; srcCogs += cogs; srcGross += rev - cogs;
      }
    }
    const scRev = sc.reduce((a, x) => a + (Number(x[3]) || 0), 0);

    // Distribute order arrays into chunks & accumulate daily_ports cube
    const pIdx = PLAT_DEFS.indexOf(pd);
    const baseMs = Date.parse(`${meta.from}T00:00:00Z`);
    const dayStrCache = new Map();
    const dtOf = (offset) => {
      if (!dayStrCache.has(offset)) {
        dayStrCache.set(offset, new Date(baseMs + Number(offset) * 86400000).toISOString().slice(0, 10));
      }
      return dayStrCache.get(offset);
    };

    for (const [k, rows] of Object.entries(oMap)) {
      const [siS, chS] = k.split("-");
      const si = Number(siS);
      const chI = Number(chS);
      if (!Number.isInteger(si) || si < 0 || si >= rawStores.length) continue;
      const ci = Math.floor(si / CHUNK_SIZE);
      chunks[ci][k] = rows;

      const sname = storesMeta[si].canon || storesMeta[si].name;
      const chName = ch[chI] || "其他";
      const pk = `${pIdx}|${chName}`;
      if (!portIdxMap.has(pk)) {
        portIdxMap.set(pk, portList.length);
        portList.push([pIdx, chName]);
      }
      const portI = portIdxMap.get(pk);
      for (const r of rows) {
        const dt = dtOf(r[0]);
        const rev = Number(r[1]) || 0;
        const cogs = Number(r[3]) || 0;
        const gross = rev - cogs;
        const aKey = `${dt}|${sname}|${portI}`;
        let a = dpAgg.get(aKey);
        if (!a) { a = [0, 0, 0]; dpAgg.set(aKey, a); }
        a[0] += 1; a[1] += rev; a[2] += gross;
        dpSrcOrders += 1; dpSrcRev += rev; dpSrcGross += gross;
      }
    }

    // Write chunks & reconcile strictly from written files
    let recOrders = 0, recRev = 0, recCogs = 0, recGross = 0;
    let minChunk = Infinity, maxChunk = 0;
    for (let ci = 0; ci < chunkCount; ci++) {
      const chunkFile = `${pd.key}_c${ci}.json`;
      const chunkStr = JSON.stringify(chunks[ci]);
      const fullChunkPath = path.join(OUT_DIR, chunkFile);
      fs.writeFileSync(fullChunkPath, chunkStr, "utf8");
      totalFiles++;
      const sz = Buffer.byteLength(chunkStr, "utf8");
      if (sz < minChunk) minChunk = sz;
      if (sz > maxChunk) maxChunk = sz;

      for (const rows of Object.values(chunks[ci])) {
        for (const r of rows) {
          recOrders += 1;
          const rev = Number(r[1]) || 0;
          const cogs = Number(r[3]) || 0;
          recRev += rev;
          recCogs += cogs;
          recGross += rev - cogs;
        }
      }
    }

    // Hard lossless reconciliation assertions (chunks === source obj.o; sc === meta)
    if (recOrders !== Number(meta.orders) || recOrders !== srcOrders) {
      throw new Error(`[${pd.key}] Order count mismatch: chunks=${recOrders} src=${srcOrders} meta=${meta.orders}`);
    }
    if (Math.abs(recRev - srcRev) >= 0.01 || Math.abs(recCogs - srcCogs) >= 0.01 || Math.abs(recGross - srcGross) >= 0.01) {
      throw new Error(`[${pd.key}] Lossless shard mismatch: revΔ=${(recRev - srcRev).toFixed(4)} cogsΔ=${(recCogs - srcCogs).toFixed(4)}`);
    }
    if (Math.abs(scRev - Number(meta.revenue)) >= 0.5) {
      throw new Error(`[${pd.key}] sc vs meta mismatch: sc=${scRev.toFixed(2)} meta=${meta.revenue}`);
    }
    const oMetaDiff = +(recRev - Number(meta.revenue)).toFixed(2);

    totalOrdersAll += recOrders;
    manifest.plats[pd.key] = {
      key: pd.key,
      name: pd.name,
      src: pd.src,
      meta,
      ch,
      channels: obj.channels || [],
      sc,
      stores: storesMeta,
      chunk_count: chunkCount,
      pn_file: pnFile,
    };

    console.log(
      `[OK] ${pd.key} (${pd.name}): ${recOrders} 单 | 收入 ¥${recRev.toFixed(2)} | 成本 ¥${recCogs.toFixed(2)} | 毛利 ¥${recGross.toFixed(2)} (${(recGross / recRev * 100).toFixed(2)}%) | ` +
      `${chunkCount} 分片 (${(minChunk / 1024).toFixed(1)}~${(maxChunk / 1024).toFixed(1)} KB) | pn ${(Buffer.byteLength(pnStr, "utf8") / 1024).toFixed(1)} KB | ` +
      `逐笔-汇总差 ${oMetaDiff >= 0 ? "+" : ""}¥${oMetaDiff} | ` +
      `门店映射 ${matchedCount}/${rawStores.length}${unmatched.length ? ` 未映射: ${unmatched.join(", ")}` : ""}`
    );
  }

  const manifestPath = path.join(OUT_DIR, "manifest.json");
  const mStr = JSON.stringify(manifest);
  fs.writeFileSync(manifestPath, mStr, "utf8");
  totalFiles++;
  console.log(`[DONE] 写入 ${totalFiles} 个文件至 ${OUT_DIR} | manifest=${(Buffer.byteLength(mStr, "utf8") / 1024).toFixed(1)} KB | 合计 ${totalOrdersAll} 单`);

  // Write compact daily x store x platform x port cube for 日度涨跌归因
  const dpDatesSet = new Set(), dpStoresSet = new Set();
  for (const k of dpAgg.keys()) {
    const [dt, sn] = k.split("|");
    dpDatesSet.add(dt); dpStoresSet.add(sn);
  }
  const dpDates = [...dpDatesSet].sort();
  const dpStores = [...dpStoresSet].sort((a, b) => a.localeCompare(b, "zh-CN"));
  const dpDIdx = new Map(dpDates.map((d, i) => [d, i]));
  const dpSIdx = new Map(dpStores.map((s, i) => [s, i]));
  const dpRows = [];
  let dpOrd = 0, dpRev = 0, dpGross = 0;
  for (const [k, v] of dpAgg.entries()) {
    const [dt, sn, piS] = k.split("|");
    const rv = Math.round(v[1] * 100) / 100;
    const gr = Math.round(v[2] * 100) / 100;
    dpRows.push([dpDIdx.get(dt), dpSIdx.get(sn), Number(piS), v[0], rv, gr]);
    dpOrd += v[0]; dpRev += rv; dpGross += gr;
  }
  if (dpOrd !== dpSrcOrders || Math.abs(dpRev - dpSrcRev) >= 0.5 || Math.abs(dpGross - dpSrcGross) >= 0.5) {
    throw new Error(`[daily_ports] Reconciliation mismatch: ord=${dpOrd}/${dpSrcOrders} rev=${dpRev.toFixed(2)}/${dpSrcRev.toFixed(2)}`);
  }
  const dpObj = {
    schema: "xdb-daily-ports-v1",
    built_at: manifest.built_at,
    plats: PLAT_DEFS.map((p) => p.name),
    dates: dpDates,
    stores: dpStores,
    ports: portList,
    rows: dpRows,
  };
  const dpPath = path.join(ONLINE_DIR, "data", "daily_ports.json");
  const dpStr = JSON.stringify(dpObj);
  fs.writeFileSync(dpPath, dpStr, "utf8");
  console.log(`[DONE] 写入 ${dpPath} (${(Buffer.byteLength(dpStr, "utf8") / 1024).toFixed(1)} KB) | ${dpDates[0]}~${dpDates[dpDates.length - 1]} (${dpDates.length}天, ${dpStores.length}店, ${portList.length}端口, ${dpRows.length}行)`);
}

main();
