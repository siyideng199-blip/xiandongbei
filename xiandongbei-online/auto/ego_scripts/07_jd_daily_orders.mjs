/**
 * SOP 3.1 & 3.2 — 京东外卖门店（D-2~D-1）、商品（D-1~D-1）、订单（当月1号~D-1）
 * 入口：https://kunce-store.jddj.com/waimai/report-download
 */
import {
  loadContext, writeStepResult, ensureTaskSpace, acquireTab, dismissPopups,
  handleLoginIfNeeded, mouseClickRect, closeCalendar, captureDownload, sleep,
} from "./_common.mjs";

const STEP_ID = "07_jd_daily_orders";
const REPORT_URL = "https://kunce-store.jddj.com/waimai/report-download";

async function setAntdDualDate(p, startYmd, endYmd, log) {
  const inputRect = await p.evaluate(() => {
    const inp = document.querySelector('input[placeholder*="开始日期"], .ant-picker-input input');
    if (!inp) return null;
    const r = inp.getBoundingClientRect();
    return { x: r.x, y: r.y, width: r.width, height: r.height };
  });
  if (!inputRect) throw new Error("未找到京东经营罗盘日期输入框");
  await mouseClickRect(p, inputRect);
  await sleep(600);

  for (const ymd of [startYmd, endYmd]) {
    const dayNum = String(Number(ymd.slice(8, 10)));
    const targetYear = ymd.slice(0, 4);
    const targetMonth = String(Number(ymd.slice(5, 7)));
    let clicked = false;
    for (let step = 0; step < 6; step++) {
      const rect = await p.evaluate(({ dayNum, targetYear, targetMonth, full }) => {
        const exact = [...document.querySelectorAll(`.ant-picker-cell-in-view[title="${full}"]`)]
          .find((el) => !el.className.includes("disabled") && el.getBoundingClientRect().width > 0);
        if (exact) {
          const r = exact.getBoundingClientRect();
          return { x: r.x, y: r.y, width: r.width, height: r.height };
        }
        const panels = [...document.querySelectorAll(".ant-picker-panel")].filter((el) => el.getBoundingClientRect().width > 0);
        for (const panel of panels) {
          const hdr = (panel.querySelector(".ant-picker-header-view")?.innerText || "");
          if (hdr.includes(targetYear) && (hdr.includes(`${targetMonth}月`) || hdr.includes(targetMonth.padStart(2, "0")))) {
            const cell = [...panel.querySelectorAll(".ant-picker-cell-in-view")]
              .find((c) => !c.className.includes("disabled") && (c.innerText || "").trim() === dayNum);
            if (cell) {
              const r = cell.getBoundingClientRect();
              return { x: r.x, y: r.y, width: r.width, height: r.height };
            }
          }
        }
        return null;
      }, { dayNum, targetYear, targetMonth, full: ymd });
      if (rect) {
        await mouseClickRect(p, rect);
        await sleep(400);
        clicked = true;
        break;
      }
      // 翻上个月
      await p.evaluate(() => {
        const prev = document.querySelector(".ant-picker-header-prev-btn");
        if (prev) prev.click();
      });
      await sleep(300);
    }
    if (!clicked) throw new Error(`京东 antd 双面板未找到日期格: ${ymd}`);
  }
  await closeCalendar(p);
  const vals = await p.evaluate(() => [...document.querySelectorAll(".ant-picker-input input")].map((i) => i.value.trim()));
  log(`JD_DATES_READ=${JSON.stringify(vals)}`);
  if (vals.length >= 2 && (vals[0] !== startYmd || vals[1] !== endYmd)) {
    throw new Error(`京东日期校验不符: 期望 ${startYmd}~${endYmd}, 实际 ${JSON.stringify(vals)}`);
  }
}

async function exportJdTab(p, ctx, tabName, startYmd, endYmd, prefix, log) {
  await p.evaluate((name) => {
    const el = [...document.querySelectorAll('.ant-tabs-tab, [role="tab"], button, span')]
      .find((n) => (n.innerText || "").trim() === name && n.getBoundingClientRect().width > 0);
    if (el) el.click();
  }, tabName);
  await sleep(1200);
  await setAntdDualDate(p, startYmd, endYmd, log);

  // 勾全选 + 点下载数据
  await p.evaluate(() => {
    for (const lb of document.querySelectorAll("label.ant-checkbox-wrapper")) {
      if ((lb.innerText || "").trim().startsWith("全选") && lb.getBoundingClientRect().width > 0) {
        const inp = lb.querySelector('input[type="checkbox"]');
        if (inp && !inp.checked) inp.click();
      }
    }
  });
  await sleep(300);
  const dlBtnRect = await p.evaluate(() => {
    const b = [...document.querySelectorAll("button, a, span")]
      .find((el) => (el.innerText || "").trim().includes("下载数据") && el.getBoundingClientRect().width > 0);
    if (!b) return null;
    const r = b.getBoundingClientRect();
    return { x: r.x, y: r.y, width: r.width, height: r.height };
  });
  if (!dlBtnRect) throw new Error(`京东未找到「下载数据」按钮 (${tabName})`);
  await mouseClickRect(p, dlBtnRect);
  log(`SUBMITTED_JD=${tabName} ${startYmd}~${endYmd}`);
  await sleep(4000);

  // 进下载列表轮询下载
  await p.evaluate(() => {
    const btn = [...document.querySelectorAll("a, button, span, div")]
      .find((el) => /前往下载列表|下载列表/.test((el.innerText || "").trim()) && el.getBoundingClientRect().width > 0);
    if (btn) btn.click();
  });
  const token = `${prefix}_${startYmd.replace(/-/g, "")}_${endYmd.replace(/-/g, "")}`;
  const deadline = Date.now() + (ctx.config.defaultPollSeconds || 240) * 1000;
  while (Date.now() < deadline) {
    await sleep(5000);
    const dlRect = await p.evaluate((tok) => {
      const ref = [...document.querySelectorAll("button, a, span")].find((el) => (el.innerText || "").trim() === "刷新");
      if (ref) ref.click();
      for (const row of document.querySelectorAll("tr, .ant-table-row")) {
        const t = row.innerText || "";
        if (!t.includes(tok)) continue;
        if (/生成中|排队|处理中/.test(t)) return { pending: true };
        const b = [...row.querySelectorAll("a, button, span")].find((el) => (el.innerText || "").trim() === "下载");
        if (b) {
          const r = b.getBoundingClientRect();
          if (r.width > 0 && r.height > 0) return { x: r.x, y: r.y, width: r.width, height: r.height };
        }
      }
      return null;
    }, token);
    if (dlRect && !dlRect.pending) {
      const saved = await captureDownload(
        p,
        async () => { await mouseClickRect(p, dlRect); },
        ctx.rawDir,
        { log, ctx, filePrefix: token, timeoutMs: 180000 }
      );
      if (saved) return { ...saved, dateRange: `${startYmd}~${endYmd}`, sourceTab: `p2 京东经营罗盘·${tabName}` };
    }
  }
  throw new Error(`京东下载列表轮询超时: ${token}`);
}

async function main() {
  const { ctx, log } = loadContext(STEP_ID);
  const { D1, D2, monthStartOfD1 } = ctx.dates;
  const files = [];
  const errs = [];
  try {
    const space = await ensureTaskSpace(ctx.spaceName, log);
    const p = await acquireTab(space, 1, "jddj.com", REPORT_URL, log);
    await p.goto(REPORT_URL);
    await sleep(3000);
    await dismissPopups(p, log);
    await handleLoginIfNeeded(p, space, log);

    await p.evaluate(() => {
      const el = [...document.querySelectorAll("a, button, span, div")].find((n) => (n.innerText || "").trim() === "数据下载" && n.getBoundingClientRect().width > 0);
      if (el) el.click();
    });
    await sleep(1500);

    try { files.push(await exportJdTab(p, ctx, "门店", D2, D1, "门店", log)); }
    catch (e) { log(`JD_STORE_ERR=${e.message}`); errs.push(`门店: ${e.message}`); }

    try { await p.goto(REPORT_URL); await sleep(2000); files.push(await exportJdTab(p, ctx, "商品", D1, D1, "商品", log)); }
    catch (e) { log(`JD_PROD_ERR=${e.message}`); errs.push(`商品: ${e.message}`); }

    try { await p.goto(REPORT_URL); await sleep(2000); files.push(await exportJdTab(p, ctx, "订单", monthStartOfD1, D1, "订单", log)); }
    catch (e) { log(`JD_ORD_ERR=${e.message}`); errs.push(`订单: ${e.message}`); }

    writeStepResult(ctx, STEP_ID, {
      status: errs.length === 0 ? "成功" : (files.length ? "部分成功" : "失败"),
      sourceTab: "p2 京东经营罗盘",
      dateRange: `${monthStartOfD1}~${D1}`,
      files,
      error: errs.join("; ") || undefined,
    });
  } catch (err) {
    log(`ERROR=${err.message}`);
    writeStepResult(ctx, STEP_ID, { status: "失败", sourceTab: "p2 京东经营罗盘", files, error: err.message });
  }
}

main();
