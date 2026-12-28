/**
 * SOP 1.2 — 美团结算源（财务账户流水，区间 当月1号~今天 D）
 * 路径：e.waimai.meituan.com -> 财务管理 -> 下载专区 -> finance/pc/download
 */
import {
  loadContext, writeStepResult, ensureTaskSpace, acquireTab, dismissPopups,
  handleLoginIfNeeded, mouseClickRect, closeCalendar, captureDownload, sleep,
} from "./_common.mjs";

const STEP_ID = "02_meituan_finance";

async function main() {
  const { ctx, log } = loadContext(STEP_ID);
  const { D, monthStartOfD } = ctx.dates;
  log(`DATES finance=${monthStartOfD}~${D}`);
  try {
    const space = await ensureTaskSpace(ctx.spaceName, log);
    const p = await acquireTab(space, 0, "meituan.com", "https://e.waimai.meituan.com/", log);
    await dismissPopups(p, log);
    await handleLoginIfNeeded(p, space, log);

    // 导航财务管理 -> 下载专区，或将 report URL 替换成 finance/pc/download
    let finUrl = await p.evaluate(() => {
      if (location.href.includes("finance/pc/download")) return location.href;
      const f = [...document.querySelectorAll("iframe")].find((x) => (x.src || "").includes("finance/pc/download"));
      if (f) return f.src;
      if (location.href.includes("bizdata_pc/report/download")) {
        return location.href.replace("bizdata_pc/report/download", "finance/pc/download");
      }
      return null;
    });
    if (!finUrl) {
      await p.evaluate(() => {
        const el = [...document.querySelectorAll("a, span, div, li")].find((n) => (n.innerText || "").trim() === "财务管理" && n.getBoundingClientRect().width > 0);
        if (el) el.click();
      });
      await sleep(2000);
      await p.evaluate(() => {
        const el = [...document.querySelectorAll("a, span, div, li")].find((n) => (n.innerText || "").trim() === "下载专区" && n.getBoundingClientRect().width > 0);
        if (el) el.click();
      });
      await sleep(3000);
      finUrl = await p.evaluate(() => {
        const f = [...document.querySelectorAll("iframe")].find((x) => (x.src || "").includes("finance/pc/download"));
        if (f) return f.src;
        const r = [...document.querySelectorAll("iframe")].find((x) => (x.src || "").includes("bizdata_pc/report/download"));
        return r ? r.src.replace("bizdata_pc/report/download", "finance/pc/download") : null;
      });
    }
    if (!finUrl) throw new Error("未找到美团财务下载专区 URL (finance/pc/download)");
    log(`GOTO_FINANCE=${finUrl}`);
    await p.goto(finUrl);
    await sleep(3000);
    await dismissPopups(p, log);

    // 点「账户流水」（实际为 <a href="javascript:;"> 节点，并校验「明细类型」筛选行消失）
    await p.evaluate(() => {
      const el = [...document.querySelectorAll("a, [role='tab'], div, button, span")].find((n) => (n.innerText || "").trim() === "账户流水" && n.getBoundingClientRect().width > 0);
      if (el) el.click();
    });
    await sleep(1000);
    const hasDetailType = await p.evaluate(() => [...document.querySelectorAll("div, span, label")].some((n) => (n.innerText || "").trim() === "明细类型" && n.getBoundingClientRect().width > 0));
    if (hasDetailType) throw new Error("切换「账户流水」标签失败：页面仍显示「明细类型」（门店账单）");

    // 按 SOP 使用 input.roo-input >> nth=0 / nth=1 填起止日期
    if (typeof p.fill === "function") {
      await p.fill("css:input.roo-input >> nth=0", monthStartOfD);
      await sleep(300);
      await p.fill("css:input.roo-input >> nth=1", D);
      await sleep(300);
    } else {
      await p.evaluate(({ s, e }) => {
        const inps = [...document.querySelectorAll("input.roo-input")];
        if (inps[0]) { inps[0].value = s; inps[0].dispatchEvent(new Event("input", { bubbles: true })); inps[0].dispatchEvent(new Event("change", { bubbles: true })); }
        if (inps[1]) { inps[1].value = e; inps[1].dispatchEvent(new Event("input", { bubbles: true })); inps[1].dispatchEvent(new Event("change", { bubbles: true })); }
      }, { s: monthStartOfD, e: D });
    }
    await closeCalendar(p);

    const vals = await p.evaluate(() => [...document.querySelectorAll("input.roo-input")].slice(0, 2).map((i) => i.value.trim()));
    log(`FINANCE_DATES_READ=${JSON.stringify(vals)}`);
    if (!vals[0]?.startsWith(monthStartOfD) || !vals[1]?.startsWith(D)) {
      throw new Error(`账户流水日期校验失败: 期望 ${monthStartOfD}~${D}, 实际 ${JSON.stringify(vals)}`);
    }

    // 点「下载账单」提交导出
    const btnRect = await p.evaluate(() => {
      const b = [...document.querySelectorAll("button, a, span")].find((el) => (el.innerText || "").trim() === "下载账单" && el.getBoundingClientRect().width > 0);
      if (!b) return null;
      const r = b.getBoundingClientRect();
      return { x: r.x, y: r.y, width: r.width, height: r.height };
    });
    if (!btnRect) throw new Error("未找到「下载账单」按钮");
    await mouseClickRect(p, btnRect);
    log(`SUBMITTED_FINANCE=${monthStartOfD}~${D}`);

    // 轮询记录列表并点「刷新」，最多 15 分钟
    const pollMin = Number(ctx.config.meituanFinancePollMinutes) || 15;
    const deadline = Date.now() + pollMin * 60 * 1000;
    const expectedName = `全部门店${monthStartOfD}~${D}订单.xlsx`;
    let saved = null;
    while (Date.now() < deadline) {
      await p.evaluate(() => {
        const ref = [...document.querySelectorAll("button, a, span")].find((el) => (el.innerText || "").trim() === "刷新" && el.getBoundingClientRect().width > 0);
        if (ref) ref.click();
      });
      await sleep(3000);
      const dlRect = await p.evaluate(({ s, e }) => {
        const rows = [...document.querySelectorAll("tr, [class*='row']")];
        for (const row of rows) {
          const t = row.innerText || "";
          if (!t.includes(s) || !t.includes(e)) continue;
          if (/生成中|排队|导出中/.test(t)) return { pending: true };
          const btn = [...row.querySelectorAll("a, button, span")].find((el) => (el.innerText || "").trim() === "下载");
          if (btn) {
            const r = btn.getBoundingClientRect();
            if (r.width > 0 && r.height > 0) return { x: r.x, y: r.y, width: r.width, height: r.height };
          }
        }
        return null;
      }, { s: monthStartOfD, e: D });
      if (dlRect && !dlRect.pending) {
        saved = await captureDownload(
          p,
          async () => { await mouseClickRect(p, dlRect); },
          ctx.rawDir,
          { log, ctx, preferredName: expectedName, filePrefix: monthStartOfD, timeoutMs: 180000 }
        );
        if (saved) break;
      }
      await sleep(12000);
    }
    if (!saved) throw new Error(`账户流水等待超时（${pollMin} 分钟）`);

    writeStepResult(ctx, STEP_ID, {
      status: "成功",
      sourceTab: "p1 美团财务账户流水",
      dateRange: `${monthStartOfD}~${D}`,
      files: [{
        ...saved,
        dateRange: `${monthStartOfD}~${D}`,
        sourceTab: "p1 美团财务账户流水",
        note: "仅作结算源；若仅含4张sheet则无推广费流水",
      }],
    });
  } catch (err) {
    log(`ERROR=${err.message}`);
    writeStepResult(ctx, STEP_ID, { status: "失败", sourceTab: "p1 美团财务账户流水", dateRange: `${monthStartOfD}~${D}`, files: [], error: err.message });
  }
}

main();
