/**
 * SOP 1.3 — 美团订单 tab CSV（当月1号~D-1，分段 <= 15 天）
 * 页签：p4（美团第二页专用，避免干扰 p1）
 */
import {
  loadContext, writeStepResult, ensureTaskSpace, acquireTab, dismissPopups,
  handleLoginIfNeeded, mouseClickRect, closeCalendar, captureDownload,
  countCsvLines, sleep,
} from "./_common.mjs";

const STEP_ID = "03_meituan_orders";

async function setDateRange(p, startYmd, endYmd, log) {
  const inputRect = await p.evaluate(() => {
    const inputs = [...document.querySelectorAll("input")].filter((el) => {
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0 && /^20\d{2}-\d{2}-\d{2}/.test((el.value || "").trim());
    });
    if (!inputs.length) return null;
    const r = inputs[0].getBoundingClientRect();
    return { x: r.x, y: r.y, width: r.width, height: r.height };
  });
  if (!inputRect) throw new Error("未找到美团订单日期输入框");
  await mouseClickRect(p, inputRect);
  await sleep(600);

  for (const ymd of [startYmd, endYmd]) {
    const dayNum = String(Number(ymd.slice(8, 10)));
    const targetYM = ymd.slice(0, 7);
    const rect = await p.evaluate(({ dayNum, targetYM, full }) => {
      const exact = [...document.querySelectorAll(`[title="${full}"], [data-date="${full}"]`)]
        .find((el) => el.getBoundingClientRect().width > 0);
      if (exact) {
        const r = exact.getBoundingClientRect();
        return { x: r.x, y: r.y, width: r.width, height: r.height };
      }
      const ymZh = `${Number(targetYM.slice(0, 4))}年${Number(targetYM.slice(5, 7))}月`;
      const panels = [...document.querySelectorAll(".roo-picker, [class*='calendar'], [class*='picker-panel']")].filter((el) => el.getBoundingClientRect().width > 0);
      for (const root of panels.length ? panels : [document.body]) {
        if (!root.innerText?.includes(ymZh) && !root.innerText?.includes(targetYM)) continue;
        const cell = [...root.querySelectorAll("td, button, span, div")].find((el) => {
          if (el.children.length > 0) return false;
          if (/disabled|prev|next|other/i.test(String(el.className || ""))) return false;
          const r = el.getBoundingClientRect();
          return r.width > 12 && r.height > 12 && r.width < 60 && (el.innerText || "").trim() === dayNum;
        });
        if (cell) {
          const r = cell.getBoundingClientRect();
          return { x: r.x, y: r.y, width: r.width, height: r.height };
        }
      }
      return null;
    }, { dayNum, targetYM, full: ymd });
    if (!rect) throw new Error(`订单日历未找到格子: ${ymd}`);
    await mouseClickRect(p, rect);
    await sleep(400);
  }
  await closeCalendar(p);
  const read = await p.evaluate(() => [...document.querySelectorAll("input")].map((i) => i.value.trim()).filter((v) => /^20\d{2}-\d{2}-\d{2}/.test(v)));
  const flat = read.flatMap((v) => v.split(/\s*(?:~|至)\s*/)).filter((v) => /^20\d{2}-\d{2}-\d{2}$/.test(v));
  if (flat[0] !== startYmd || flat[1] !== endYmd) {
    throw new Error(`订单日期校验不符: 期望 ${startYmd}~${endYmd}, 实际 ${JSON.stringify(flat)}`);
  }
  log(`DATES_OK=${startYmd}~${endYmd}`);
}

async function clickRowDownload(p, matchToken, ctx, seg, log) {
  const deadline = Date.now() + (ctx.config.defaultPollSeconds || 240) * 1000;
  while (Date.now() < deadline) {
    const dlRect = await p.evaluate((token) => {
      const rows = [...document.querySelectorAll("tr, [class*='row'], [class*='record']")];
      for (const row of rows) {
        const txt = row.innerText || "";
        if (!txt.includes(token)) continue;
        if (/生成中|排队|处理中/.test(txt)) return { pending: true };
        // SOP 1.3：点击目标行最内层 span.Download_EnvFvo
        const inner = [...row.querySelectorAll("span.Download_EnvFvo")].pop() ||
          [...row.querySelectorAll("button, a, span")].find((el) => (el.innerText || "").trim() === "下载");
        if (inner) {
          const r = inner.getBoundingClientRect();
          if (r.width > 0 && r.height > 0) return { x: r.x, y: r.y, width: r.width, height: r.height };
        }
      }
      return null;
    }, matchToken);
    if (dlRect && !dlRect.pending) {
      return captureDownload(
        p,
        async () => { await mouseClickRect(p, dlRect); },
        ctx.rawDir,
        { log, ctx, filePrefix: matchToken, timeoutMs: 180000 }
      );
    }
    await sleep(5000);
  }
  return null;
}

async function main() {
  const { ctx, log } = loadContext(STEP_ID);
  const segs = ctx.meituanOrderSegments || [];
  log(`SEGMENTS=${JSON.stringify(segs)}`);
  const files = [];
  const errs = [];
  try {
    const space = await ensureTaskSpace(ctx.spaceName, log);
    const p = await acquireTab(space, 3, "bizdata_pc/report/download", "https://e.waimai.meituan.com/", log);
    await dismissPopups(p, log);
    await handleLoginIfNeeded(p, space, log);

    const ifrUrl = await p.evaluate(() => {
      if (location.href.includes("bizdata_pc/report/download")) return location.href;
      const f = [...document.querySelectorAll("iframe")].find((x) => (x.src || "").includes("bizdata_pc/report/download"));
      return f ? f.src : null;
    });
    if (ifrUrl && !(typeof p.url === "function" && p.url().includes("bizdata_pc/report/download"))) {
      await p.goto(ifrUrl);
      await sleep(2500);
    }
    await p.evaluate(() => {
      const el = [...document.querySelectorAll("[role='tab'], .roo-tab, div, button, span")].find((n) => n.children.length === 0 && (n.innerText || "").trim() === "订单" && n.getBoundingClientRect().width > 0);
      if (el) el.click();
    });
    await sleep(1500);

    for (const seg of segs) {
      const matchToken = `订单_全部门店_${seg.start.replace(/-/g, "")}_${seg.end.replace(/-/g, "")}`;
      try {
        await setDateRange(p, seg.start, seg.end, log);
        const btnRect = await p.evaluate(() => {
          const dl = [...document.querySelectorAll("button, a, span")].find((el) => (el.innerText || "").trim() === "下载数据" && el.getBoundingClientRect().width > 0);
          if (!dl) return null;
          let box = dl.parentElement;
          while (box && box !== document.body && !(box.innerText || "").includes("可选内容")) box = box.parentElement;
          const labels = [...(box || document.body).querySelectorAll("label.roo-checkbox")];
          for (const lb of labels) {
            if ((lb.innerText || "").trim().startsWith("全选")) {
              const inp = lb.querySelector('input[type="checkbox"]');
              if (inp && !inp.checked) inp.click();
            }
          }
          const r = dl.getBoundingClientRect();
          return { x: r.x, y: r.y, width: r.width, height: r.height };
        });
        if (!btnRect) throw new Error("未找到「下载数据」按钮");
        await mouseClickRect(p, btnRect);
        log(`SUBMITTED_ORDER_SEG=${seg.start}~${seg.end}`);
        await sleep(4000);

        // 首段若 SAVED=null，按 SOP 仅重试点击下载（不重复提交日期表单）
        let saved = await clickRowDownload(p, matchToken, ctx, seg, log);
        if (!saved) {
          log(`RETRY_DOWNLOAD_ONLY=${matchToken}`);
          saved = await clickRowDownload(p, matchToken, ctx, seg, log);
        }
        if (!saved) throw new Error(`订单分段未落盘: ${matchToken}`);
        files.push({
          ...saved,
          rows: countCsvLines(saved.path),
          dateRange: `${seg.start}~${seg.end}`,
          sourceTab: "p4 美团订单 tab",
        });
      } catch (e) {
        log(`SEG_ERR ${seg.start}~${seg.end}: ${e.message}`);
        errs.push(`${seg.start}~${seg.end}: ${e.message}`);
      }
    }

    writeStepResult(ctx, STEP_ID, {
      status: errs.length === 0 ? "成功" : (files.length ? "部分成功" : "失败"),
      sourceTab: "p4 美团订单 tab",
      dateRange: `${ctx.dates.monthStartOfD1}~${ctx.dates.D1}`,
      files,
      error: errs.join("; ") || undefined,
    });
  } catch (err) {
    log(`ERROR=${err.message}`);
    writeStepResult(ctx, STEP_ID, { status: "失败", sourceTab: "p4 美团订单 tab", files, error: err.message });
  }
}

main();
