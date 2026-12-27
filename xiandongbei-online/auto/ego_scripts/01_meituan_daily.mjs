/**
 * SOP 1.1 — 美团门店日明细（D-2~D-1）+ 商品销量（单日 D-1）
 * 页签：p1（e.waimai.meituan.com -> 经营罗盘 -> 报表下载 -> bizdata_pc/report/download）
 */
import {
  loadContext, writeStepResult, ensureTaskSpace, acquireTab, dismissPopups,
  handleLoginIfNeeded, mouseClickRect, closeCalendar, captureDownload,
  countCsvLines, sleep,
} from "./_common.mjs";

const STEP_ID = "01_meituan_daily";

async function setMeituanDateRange(p, startYmd, endYmd, log) {
  const readDates = async () => p.evaluate(() =>
    [...document.querySelectorAll("input")]
      .map((el) => (el.value || "").trim())
      .filter((v) => /^20\d{2}-\d{2}-\d{2}/.test(v))
  );
  const before = await readDates();
  const norm = (arr) => arr.flatMap((v) => v.split(/\s*(?:~|至)\s*/)).filter((v) => /^20\d{2}-\d{2}-\d{2}$/.test(v));
  const cur = norm(before);
  if (cur[0] === startYmd && cur[1] === endYmd) {
    log(`DATES_OK=${startYmd}~${endYmd} (已匹配)`);
    return true;
  }

  // 真实点击第一个日期输入框打开日历面板，逐个点击起止日期
  const inputRect = await p.evaluate(() => {
    const inputs = [...document.querySelectorAll("input")].filter((el) => {
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0 && /^20\d{2}-\d{2}-\d{2}/.test((el.value || "").trim());
    });
    if (!inputs.length) return null;
    const r = inputs[0].getBoundingClientRect();
    return { x: r.x, y: r.y, width: r.width, height: r.height };
  });
  if (!inputRect) throw new Error("未找到美团日期输入框");
  await mouseClickRect(p, inputRect);
  await sleep(600);

  const clickDay = async (ymd) => {
    const dayNum = String(Number(ymd.slice(8, 10)));
    const targetYM = ymd.slice(0, 7);
    const rect = await p.evaluate(({ dayNum, targetYM }) => {
      const panels = [...document.querySelectorAll(".roo-picker, .calendar, [class*='calendar'], [class*='picker-panel'], [class*='date-panel']")]
        .filter((el) => el.getBoundingClientRect().width > 0);
      const searchRoots = panels.length ? panels : [document.body];
      // 优先找 title/data-date 精确匹配
      for (const root of searchRoots) {
        const exact = [...root.querySelectorAll(`[title="${targetYM}-${String(dayNum).padStart(2, "0")}"], [data-date="${targetYM}-${String(dayNum).padStart(2, "0")}"]`)]
          .find((el) => el.getBoundingClientRect().width > 0);
        if (exact) {
          const r = exact.getBoundingClientRect();
          return { x: r.x, y: r.y, width: r.width, height: r.height };
        }
      }
      // 兜底：按月份标题 + 日号格子坐标
      const ymZh = `${Number(targetYM.slice(0, 4))}年${Number(targetYM.slice(5, 7))}月`;
      for (const root of searchRoots) {
        const text = root.innerText || "";
        if (!text.includes(ymZh) && !text.includes(targetYM)) continue;
        const cells = [...root.querySelectorAll("td, button, span, div")]
          .filter((el) => {
            if (el.children.length > 0) return false;
            const cls = String(el.className || "");
            if (/disabled|prev|next|other|out/i.test(cls)) return false;
            const r = el.getBoundingClientRect();
            return r.width > 12 && r.height > 12 && r.width < 60 && (el.innerText || "").trim() === dayNum;
          });
        if (cells.length) {
          const r = cells[0].getBoundingClientRect();
          return { x: r.x, y: r.y, width: r.width, height: r.height };
        }
      }
      return null;
    }, { dayNum, targetYM });
    if (!rect) throw new Error(`日历面板中未找到日期格: ${ymd}`);
    await mouseClickRect(p, rect);
    await sleep(400);
  };

  await clickDay(startYmd);
  await clickDay(endYmd);
  await closeCalendar(p);

  const after = norm(await readDates());
  if (after[0] !== startYmd || after[1] !== endYmd) {
    throw new Error(`日期校验不符: 期望 ${startYmd}~${endYmd}, 实际 ${JSON.stringify(after)}`);
  }
  log(`DATES_SET=${after[0]}~${after[1]}`);
  return true;
}

async function checkAllInDownloadForm(p, mustContainText, log) {
  const res = await p.evaluate((mustText) => {
    const dlBtns = [...document.querySelectorAll("button, a, span")].filter((el) => {
      const t = (el.innerText || "").trim();
      const r = el.getBoundingClientRect();
      return t === "下载数据" && r.width > 0 && r.height > 0;
    });
    if (!dlBtns.length) return { ok: false, reason: "未找到可见「下载数据」按钮" };
    let container = dlBtns[0].parentElement;
    while (container && container !== document.body) {
      const txt = container.innerText || "";
      if (txt.includes("可选内容") && (!mustText || txt.includes(mustText))) break;
      container = container.parentElement;
    }
    if (!container || container === document.body) container = document.body;
    const labels = [...container.querySelectorAll("label.roo-checkbox, label")].filter((lb) => {
      const t = (lb.innerText || "").trim();
      return (t === "全选" || t.startsWith("全选")) && lb.getBoundingClientRect().width > 0;
    });
    let clicked = 0;
    for (const lb of labels) {
      const inp = lb.querySelector('input[type="checkbox"]') || lb;
      const checked = inp.checked || lb.className.includes("checked") || lb.getAttribute("aria-checked") === "true";
      if (!checked) { inp.click(); clicked++; }
    }
    const br = dlBtns[0].getBoundingClientRect();
    return {
      ok: true,
      hasMustText: !mustText || (container.innerText || "").includes(mustText),
      selectAllFound: labels.length,
      clicked,
      btnRect: { x: br.x, y: br.y, width: br.width, height: br.height },
    };
  }, mustContainText);
  log(`FORM_CHECK=${JSON.stringify(res)}`);
  if (!res.ok) throw new Error(res.reason);
  if (mustContainText && !res.hasMustText) {
    throw new Error(`表单未包含必选字段「${mustContainText}」`);
  }
  return res.btnRect;
}

async function runTabExport(p, ctx, tabLabel, startYmd, endYmd, mustField, prefix, log) {
  await p.evaluate((label) => {
    const els = [...document.querySelectorAll("[role='tab'], .roo-tab, div, button, span")];
    const target = els.find((el) => el.children.length === 0 && (el.innerText || "").trim() === label && el.getBoundingClientRect().width > 0);
    if (target) target.click();
  }, tabLabel);
  await sleep(1200);
  await setMeituanDateRange(p, startYmd, endYmd, log);
  const btnRect = await checkAllInDownloadForm(p, mustField, log);
  await mouseClickRect(p, btnRect);
  log(`SUBMITTED=${tabLabel} ${startYmd}~${endYmd}`);
  await sleep(4000);

  // 轮询下载列表并点击目标行下载
  const deadline = Date.now() + (ctx.config.defaultPollSeconds || 240) * 1000;
  const sC = startYmd.replace(/-/g, ""), eC = endYmd.replace(/-/g, "");
  const matchToken = `${prefix}_全部门店_${sC}_${eC}`;
  while (Date.now() < deadline) {
    const dlRect = await p.evaluate(({ token }) => {
      const rows = [...document.querySelectorAll("tr, [class*='row'], [class*='record']")];
      for (const row of rows) {
        const txt = row.innerText || "";
        if (!txt.includes(token)) continue;
        if (/生成中|排队|处理中/.test(txt)) return { pending: true };
        const span = row.querySelector("span.Download_EnvFvo") ||
          [...row.querySelectorAll("button, a, span")].find((el) => (el.innerText || "").trim() === "下载");
        if (span) {
          const r = span.getBoundingClientRect();
          if (r.width > 0 && r.height > 0) return { x: r.x, y: r.y, width: r.width, height: r.height };
        }
      }
      return null;
    }, { token: matchToken });
    if (dlRect && !dlRect.pending) {
      const saved = await captureDownload(
        p,
        async () => { await mouseClickRect(p, dlRect); },
        ctx.rawDir,
        { log, ctx, filePrefix: matchToken, timeoutMs: 90000 }
      );
      if (saved) {
        return {
          ...saved,
          rows: countCsvLines(saved.path),
          dateRange: `${startYmd}~${endYmd}`,
          sourceTab: `p1 美团报表下载·${tabLabel}`,
        };
      }
    }
    await sleep(4000);
  }
  throw new Error(`轮询超时，未落盘 ${matchToken}`);
}

async function main() {
  const { ctx, log } = loadContext(STEP_ID);
  const { D1, D2 } = ctx.dates;
  log(`DATES store=${D2}~${D1} product=${D1}~${D1}`);
  const files = [];
  try {
    const space = await ensureTaskSpace(ctx.spaceName, log);
    const p = await acquireTab(space, 0, "meituan.com", "https://e.waimai.meituan.com/", log);
    await dismissPopups(p, log);
    await handleLoginIfNeeded(p, space, log);

    // 进入经营罗盘 -> 报表下载 -> 取 bizdata_pc/report/download iframe 直链
    const reportUrl = await p.evaluate(async () => {
      if (location.href.includes("bizdata_pc/report/download")) return location.href;
      const ifr = [...document.querySelectorAll("iframe")].find((f) => (f.src || "").includes("bizdata_pc/report/download"));
      return ifr ? ifr.src : null;
    });
    if (reportUrl) {
      if (!p.url?.()?.includes?.("bizdata_pc/report/download")) await p.goto(reportUrl);
    } else {
      await p.evaluate(() => {
        const clickTxt = (t) => {
          const el = [...document.querySelectorAll("a, span, div, li")].find((n) => (n.innerText || "").trim() === t && n.getBoundingClientRect().width > 0);
          if (el) el.click();
        };
        clickTxt("经营罗盘");
      });
      await sleep(2500);
      await p.evaluate(() => {
        const el = [...document.querySelectorAll("a, span, div, li")].find((n) => (n.innerText || "").trim() === "报表下载" && n.getBoundingClientRect().width > 0);
        if (el) el.click();
      });
      await sleep(3000);
      const ifrUrl = await p.evaluate(() => {
        const f = [...document.querySelectorAll("iframe")].find((x) => (x.src || "").includes("bizdata_pc/report/download"));
        return f ? f.src : null;
      });
      if (!ifrUrl) throw new Error("未找到美团报表下载 iframe (bizdata_pc/report/download)");
      log(`GOTO_IFRAME=${ifrUrl}`);
      await p.goto(ifrUrl);
    }
    await sleep(2500);
    await dismissPopups(p, log);

    files.push(await runTabExport(p, ctx, "门店", D2, D1, "", "门店", log));
    files.push(await runTabExport(p, ctx, "商品", D1, D1, "商品销量", "商品", log));

    writeStepResult(ctx, STEP_ID, { status: "成功", sourceTab: "p1 美团报表下载", dateRange: `${D2}~${D1}`, files });
  } catch (err) {
    log(`ERROR=${err.message}`);
    writeStepResult(ctx, STEP_ID, {
      status: files.length ? "部分成功" : "失败",
      sourceTab: "p1 美团报表下载",
      dateRange: `${D2}~${D1}`,
      files,
      error: err.message,
    });
  }
}

main();
