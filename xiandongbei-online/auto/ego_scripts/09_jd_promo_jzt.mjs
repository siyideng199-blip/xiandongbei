/**
 * SOP 3.4 — 京准通「京东推广分日报表」（补齐京东推广花费！）
 * 入口：https://jzt.jd.com/report/index.html#/store/effect/index?objective=store
 * 产出：鲜东北_门店报表_按门店查看_YYYYMMDD_YYYYMMDD.csv（17 列）
 */
import {
  loadContext, writeStepResult, ensureTaskSpace, acquireTab, dismissPopups,
  handleLoginIfNeeded, mouseClickRect, captureDownload, countCsvLines, sleep,
} from "./_common.mjs";

const STEP_ID = "09_jd_promo_jzt";
const JZT_URL = "https://jzt.jd.com/report/index.html#/store/effect/index?objective=store";

async function main() {
  const { ctx, log } = loadContext(STEP_ID);
  const { monthStartOfD1, D1, compactMonthStartD1, compactD1 } = ctx.dates;
  log(`DATES jzt=${monthStartOfD1}~${D1}`);
  try {
    const space = await ensureTaskSpace(ctx.spaceName, log);
    const p = await acquireTab(space, 1, "jzt.jd.com", JZT_URL, log);
    await p.goto(JZT_URL);
    await sleep(3500);
    await dismissPopups(p, log);
    await handleLoginIfNeeded(p, space, log);

    // 1. 点「自定义」并打开开始日期 input
    await p.evaluate(() => {
      const btn = [...document.querySelectorAll("button, span, label, li")]
        .find((el) => (el.innerText || "").trim() === "自定义" && el.getBoundingClientRect().width > 0);
      if (btn) btn.click();
    });
    await sleep(600);

    const startRect = await p.evaluate(() => {
      const inp = document.querySelector('input[placeholder="开始日期"]');
      if (!inp) return null;
      const r = inp.getBoundingClientRect();
      return { x: r.x, y: r.y, width: r.width, height: r.height };
    });
    if (!startRect) throw new Error('未找到 input[placeholder="开始日期"]');
    await mouseClickRect(p, startRect);
    await sleep(600);

    for (const ymd of [monthStartOfD1, D1]) {
      const dayNum = String(Number(ymd.slice(8, 10)));
      const cellRect = await p.evaluate(({ dayNum }) => {
        const roots = [...document.querySelectorAll(".jad-date-picker-content-left, .jad-date-picker-content-right")];
        const searchRoots = roots.length ? roots : [document.body];
        for (const root of searchRoots) {
          const cells = [...root.querySelectorAll("span.jad-date-picker-cell")].filter((el) => {
            const cls = String(el.className || "");
            if (/disabled|prev-month|next-month/.test(cls)) return false;
            const r = el.getBoundingClientRect();
            return r.width > 0 && r.height > 0 && (el.innerText || "").trim() === dayNum;
          });
          if (cells.length) {
            const r = cells[0].getBoundingClientRect();
            return { x: r.x, y: r.y, width: r.width, height: r.height };
          }
        }
        return null;
      }, { dayNum });
      if (!cellRect) throw new Error(`京准通日历未找到日期格: ${ymd}`);
      await mouseClickRect(p, cellRect);
      await sleep(400);
    }

    const dateVals = await p.evaluate(() => [
      document.querySelector('input[placeholder="开始日期"]')?.value?.trim() || "",
      document.querySelector('input[placeholder="结束日期"]')?.value?.trim() || "",
    ]);
    log(`JZT_DATES_READ=${JSON.stringify(dateVals)}`);
    if (dateVals[0] !== monthStartOfD1 || dateVals[1] !== D1) {
      throw new Error(`京准通日期校验失败: 期望 [${monthStartOfD1}, ${D1}], 实际 ${JSON.stringify(dateVals)}`);
    }

    // 2. 点「按门店查看」
    await p.evaluate(() => {
      const el = [...document.querySelectorAll("span.jad-radio-label")]
        .find((n) => (n.innerText || "").trim() === "按门店查看" && n.getBoundingClientRect().width > 0);
      if (el) el.click();
    });
    await sleep(600);

    // 3. 确认「分日报告」checked（保持资金/推广产品默认全选，绝不取消）
    const dailyOk = await p.evaluate(() => {
      const lb = [...document.querySelectorAll("label.jad-checkbox-wrapper")]
        .find((el) => (el.innerText || "").includes("分日报告") && el.getBoundingClientRect().width > 0);
      if (!lb) return false;
      if (!lb.className.includes("checked")) {
        const inp = lb.querySelector('input[type="checkbox"]');
        if (inp) inp.click(); else lb.click();
      }
      return lb.className.includes("checked") || !!lb.querySelector('input[type="checkbox"]')?.checked;
    });
    log(`JZT_DAILY_REPORT_CHECKED=${dailyOk}`);
    if (!dailyOk) throw new Error("未能勾选「分日报告」");

    // 4. 点「查询」，等 6 秒
    await p.evaluate(() => {
      const btn = [...document.querySelectorAll("button")].find((b) => (b.innerText || "").trim() === "查询" && b.getBoundingClientRect().width > 0);
      if (btn) btn.click();
    });
    await sleep(6000);

    // 5. 滚轮下移直到 button[title="下载报表"] 进入视口 (y < 950)，真实点击，再点气泡「开始生成」
    let btnRect = null;
    for (let i = 0; i < 12; i++) {
      btnRect = await p.evaluate(() => {
        const b = document.querySelector('button[title="下载报表"]');
        if (!b) return null;
        const r = b.getBoundingClientRect();
        return r.width > 0 && r.height > 0 ? { x: r.x, y: r.y, width: r.width, height: r.height } : null;
      });
      if (btnRect && btnRect.y >= 20 && btnRect.y < 950) break;
      if (p.mouse && typeof p.mouse.wheel === "function") {
        await p.mouse.wheel(0, 450);
      } else {
        await p.evaluate(() => window.scrollBy(0, 450));
      }
      await sleep(350);
    }
    if (!btnRect || btnRect.y >= 950) throw new Error('未能滚动到 button[title="下载报表"]');
    await mouseClickRect(p, btnRect);
    await sleep(900);

    // 必须点击气泡内「开始生成」
    const genRect = await p.evaluate(() => {
      const btn = [...document.querySelectorAll("button, a, span")]
        .find((el) => (el.innerText || "").trim() === "开始生成" && el.getBoundingClientRect().width > 0);
      if (!btn) return null;
      const r = btn.getBoundingClientRect();
      return { x: r.x, y: r.y, width: r.width, height: r.height };
    });
    if (!genRect) throw new Error("未弹出「开始生成」确认气泡（漏点会只发 check 不生成）");
    await mouseClickRect(p, genRect);
    log(`JZT_SUBMITTED=${monthStartOfD1}~${D1}`);
    await sleep(2500);

    // 6. 点顶部「下载管理」并轮询「报表已生成」
    await p.evaluate(() => {
      const el = [...document.querySelectorAll("a, button, span, div")]
        .find((n) => (n.innerText || "").trim() === "下载管理" && n.getBoundingClientRect().width > 0);
      if (el) el.click();
    });
    const matchToken = `鲜东北_门店报表_按门店查看_${compactMonthStartD1}_${compactD1}`;
    const expectedName = `${matchToken}.csv`;
    const deadline = Date.now() + (ctx.config.defaultPollSeconds || 240) * 1000;
    let saved = null;
    while (Date.now() < deadline) {
      await sleep(5000);
      const dlRect = await p.evaluate((tok) => {
        const ref = [...document.querySelectorAll("button, a, span")].find((el) => (el.innerText || "").trim() === "刷新");
        if (ref) ref.click();
        for (const row of document.querySelectorAll("tr, [class*='table-row']")) {
          const t = row.innerText || "";
          if (!t.includes(tok)) continue;
          if (!t.includes("报表已生成")) return { pending: true };
          const btn = [...row.querySelectorAll("a, button, span")].find((el) => (el.innerText || "").trim() === "下载");
          if (btn) {
            const r = btn.getBoundingClientRect();
            if (r.width > 0 && r.height > 0) return { x: r.x, y: r.y, width: r.width, height: r.height };
          }
        }
        return null;
      }, matchToken);
      if (dlRect && !dlRect.pending) {
        saved = await captureDownload(
          p,
          async () => { await mouseClickRect(p, dlRect); },
          ctx.rawDir,
          { log, ctx, preferredName: expectedName, filePrefix: matchToken, timeoutMs: 120000 }
        );
        if (saved) break;
      }
    }
    if (!saved) throw new Error(`京准通下载列表轮询超时: ${matchToken}`);

    writeStepResult(ctx, STEP_ID, {
      status: "成功",
      sourceTab: "p2 京准通·下载管理",
      dateRange: `${monthStartOfD1}~${D1}`,
      files: [{
        ...saved,
        rows: countCsvLines(saved.path),
        dateRange: `${monthStartOfD1}~${D1}`,
        sourceTab: "p2 京准通·下载管理",
        note: "17列分日推广报表（已保留默认全选）",
      }],
    });
  } catch (err) {
    log(`ERROR=${err.message}`);
    writeStepResult(ctx, STEP_ID, { status: "失败", sourceTab: "p2 京准通·下载管理", dateRange: `${monthStartOfD1}~${D1}`, files: [], error: err.message });
  }
}

main();
