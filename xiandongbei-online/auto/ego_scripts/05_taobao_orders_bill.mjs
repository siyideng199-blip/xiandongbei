/**
 * SOP 2.2 — 淘宝财务账单（bill-download 孤立世界）+ 订单下载（melody-stats-next 孤立世界）
 * 区间：当月1号 ~ D-1
 */
import {
  loadContext, writeStepResult, ensureTaskSpace, acquireTab, dismissPopups,
  handleLoginIfNeeded, evalInFrame, captureDownload, closeCalendar, sleep,
} from "./_common.mjs";

const STEP_ID = "05_taobao_orders_bill";
const HOME_URL = "https://melody.shop.ele.me/app/chain/90719599/home#app.chainshop.home";
const DOWNLOAD_CENTER_URL = "https://melody.shop.ele.me/app/chain/90719599/downloadCenter#app.chainshop.downloadCenter";

async function downloadTaobaoBill(p, ctx, startYmd, endYmd, log) {
  await p.goto(HOME_URL);
  await sleep(3000);
  await dismissPopups(p, log);
  await p.evaluate(() => {
    const clickTxt = (t) => {
      const el = [...document.querySelectorAll("a, span, div, li")].find((n) => (n.innerText || "").trim() === t && n.getBoundingClientRect().width > 0);
      if (el) el.click();
    };
    clickTxt("财务管理");
  });
  await sleep(1500);
  await p.evaluate(() => {
    const el = [...document.querySelectorAll("a, span, div, li")].find((n) => (n.innerText || "").trim() === "财务下载" && n.getBoundingClientRect().width > 0);
    if (el) el.click();
  });
  await sleep(3500);

  // 在 bill-download 孤立世界操作自定义日期 -> 导出
  const submitRes = await evalInFrame(p, "bill-download", `(async () => {
    const wait = (ms) => new Promise(r => setTimeout(r, ms));
    const customBtn = [...document.querySelectorAll('div[class*="radio-item"], label, span')]
      .find(el => (el.innerText || '').trim() === '自定义' && el.getBoundingClientRect().width > 0);
    if (customBtn) customBtn.click();
    await wait(500);
    const suffix = document.querySelector('.cook-picker-suffix') || document.querySelector('input[placeholder*="开始"]');
    if (!suffix) return { ok: false, reason: '未找到 .cook-picker-suffix' };
    suffix.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
    suffix.click();
    await wait(600);
    const pick = async (ymd) => {
      for (let i = 0; i < 6; i++) {
        const cell = [...document.querySelectorAll('td[title="' + ymd + '"]')]
          .find(td => td.getBoundingClientRect().width > 0 && !td.className.includes('disabled'));
        if (cell) { cell.click(); await wait(400); return true; }
        const targetYM = ymd.slice(0, 7);
        const hdrText = [...document.querySelectorAll('.cook-picker-header-view, [class*="header-view"]')].map(h => h.innerText).join(' ');
        const btnCls = hdrText.includes('2026年12') && targetYM < '2026-12' ? '.cook-picker-prev-month, .cook-picker-header-prev-btn' : '.cook-picker-next-month, .cook-picker-header-next-btn';
        const nav = document.querySelector(btnCls);
        if (nav) nav.click();
        await wait(350);
      }
      return false;
    };
    if (!(await pick(${JSON.stringify(startYmd)}))) return { ok: false, reason: '账单未找到开始日 ' + ${JSON.stringify(startYmd)} };
    if (!(await pick(${JSON.stringify(endYmd)}))) return { ok: false, reason: '账单未找到结束日 ' + ${JSON.stringify(endYmd)} };
    const expBtn = [...document.querySelectorAll('button')].find(b => (b.innerText || '').trim().includes('导出') && b.getBoundingClientRect().width > 0);
    if (!expBtn) return { ok: false, reason: '未找到「导出」按钮' };
    expBtn.click();
    return { ok: true };
  })()`);
  log(`TAOBAO_BILL_SUBMIT=${JSON.stringify(submitRes)}`);
  if (!submitRes?.ok) throw new Error(submitRes?.reason || "淘宝账单导出提交失败");

  const deadline = Date.now() + (ctx.config.defaultPollSeconds || 240) * 1000;
  const matchA = `${startYmd} - ${endYmd}`;
  const matchB = `${startYmd}~${endYmd}`;
  while (Date.now() < deadline) {
    await sleep(6000);
    const ready = await evalInFrame(p, "bill-download", `(() => {
      const ref = [...document.querySelectorAll('button, span, a')].find(el => (el.innerText || '').trim() === '刷新');
      if (ref) ref.click();
      const rows = [...document.querySelectorAll('tr, [class*="table-row"]')];
      for (const row of rows) {
        const t = row.innerText || '';
        if (!t.includes(${JSON.stringify(matchA)}) && !t.includes(${JSON.stringify(matchB)}) && !(t.includes(${JSON.stringify(startYmd)}) && t.includes(${JSON.stringify(endYmd)}))) continue;
        if (t.includes('导出成功')) {
          const btn = [...row.querySelectorAll('a, button, span')].find(el => (el.innerText || '').trim().includes('下载'));
          if (btn) return { found: true, ready: true };
        }
        return { found: true, ready: false };
      }
      return { found: false, ready: false };
    })()`);
    if (ready?.ready) {
      const saved = await captureDownload(
        p,
        async () => {
          await evalInFrame(p, "bill-download", `(() => {
            const rows = [...document.querySelectorAll('tr, [class*="table-row"]')];
            for (const row of rows) {
              const t = row.innerText || '';
              if (!(t.includes(${JSON.stringify(startYmd)}) && t.includes(${JSON.stringify(endYmd)}) && t.includes('导出成功'))) continue;
              const btn = [...row.querySelectorAll('a, button, span')].find(el => (el.innerText || '').trim().includes('下载'));
              if (btn) { btn.click(); return true; }
            }
            return false;
          })()`);
        },
        ctx.rawDir,
        {
          log,
          ctx,
          preferredName: `淘宝外卖账单_${startYmd.replace(/-/g, "")}至${endYmd.replace(/-/g, "")}_账单.xlsx`,
          urlPattern: /aliyuncs\.com/i,
          timeoutMs: 180000,
        }
      );
      if (saved) {
        return {
          ...saved,
          dateRange: `${startYmd}~${endYmd}`,
          sourceTab: "p3 淘宝财务下载·bill-download",
          note: "含「外卖账单明细」sheet",
        };
      }
    }
  }
  throw new Error(`淘宝账单导出等待超时: ${startYmd}~${endYmd}`);
}

async function downloadTaobaoOrders(p, ctx, startYmd, endYmd, log) {
  await p.goto(DOWNLOAD_CENTER_URL);
  await sleep(3000);
  await p.evaluate(() => {
    const tab = [...document.querySelectorAll('[role="tab"], .ant-tabs-tab, div, button')].find((el) => (el.innerText || "").trim() === "报表下载" && el.getBoundingClientRect().width > 0);
    if (tab) tab.click();
  });
  await sleep(3000);

  const subRes = await evalInFrame(p, "melody-stats-next", `(async () => {
    const wait = (ms) => new Promise(r => setTimeout(r, ms));
    const tab = [...document.querySelectorAll('.ant-tabs-tab, [role="tab"], span')].find(el => (el.innerText || '').trim() === '订单下载' && el.getBoundingClientRect().width > 0);
    if (tab) tab.click();
    await wait(1200);
    const allSt = [...document.querySelectorAll('label, button, span')].find(el => (el.innerText || '').trim() === '全部门店' && el.getBoundingClientRect().width > 0);
    if (allSt) allSt.click();
    await wait(400);
    const sInp = document.querySelector('input[placeholder="开始日期"]');
    if (!sInp) return { ok: false, reason: '未找到订单下载开始日期输入框' };
    sInp.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
    sInp.click();
    await wait(600);
    const pick = async (ymd) => {
      const dd = [...document.querySelectorAll('.ant-picker-dropdown')].find(d => d.getBoundingClientRect().width > 0);
      if (!dd) return false;
      const cell = [...dd.querySelectorAll('td[title="' + ymd + '"] .ant-picker-cell-inner, td[title="' + ymd + '"]')][0];
      if (!cell) return false;
      cell.click();
      await wait(400);
      return true;
    };
    if (!(await pick(${JSON.stringify(startYmd)}))) return { ok: false, reason: '订单日历未找到开始日 ' + ${JSON.stringify(startYmd)} };
    if (!(await pick(${JSON.stringify(endYmd)}))) return { ok: false, reason: '订单日历未找到结束日 ' + ${JSON.stringify(endYmd)} };
    for (const lb of document.querySelectorAll('label.ant-checkbox-wrapper')) {
      if ((lb.innerText || '').trim() === '全选' && lb.getBoundingClientRect().width > 0) {
        if (!lb.classList.contains('ant-checkbox-wrapper-checked')) {
          const inp = lb.querySelector('input'); if (inp) inp.click(); else lb.click();
        }
      }
    }
    const btn = [...document.querySelectorAll('button')].find(b => (b.innerText || '').trim().replace(/\\s+/g,'') === '下载数据' && b.getBoundingClientRect().width > 0);
    if (!btn) return { ok: false, reason: '未找到「下载数据」按钮' };
    btn.click();
    return { ok: true };
  })()`);
  await closeCalendar(p);
  log(`TAOBAO_ORD_SUBMIT=${JSON.stringify(subRes)}`);
  if (!subRes?.ok) throw new Error(subRes?.reason || "淘宝订单下载提交失败");

  const token = `订单下载_${startYmd.replace(/-/g, "")}至${endYmd.replace(/-/g, "")}`;
  await sleep(10000);
  await evalInFrame(p, "melody-stats-next", `(() => {
    const t = [...document.querySelectorAll('.ant-tabs-tab')].find(el => (el.innerText || '').trim() === '下载管理');
    if (t) t.click();
  })()`);
  const deadline = Date.now() + (ctx.config.defaultPollSeconds || 240) * 1000;
  while (Date.now() < deadline) {
    await sleep(6000);
    const st = await evalInFrame(p, "melody-stats-next", `(() => {
      const ref = [...document.querySelectorAll('button, a, span')].find(el => (el.innerText || '').trim() === '刷新');
      if (ref) ref.click();
      for (const row of document.querySelectorAll('tr, .ant-table-row')) {
        const t = row.innerText || '';
        if (!t.includes(${JSON.stringify(token)})) continue;
        if (/生成中|排队|处理中/.test(t)) return { pending: true };
        if ([...row.querySelectorAll('a, button, span')].find(el => (el.innerText || '').trim() === '下载')) return { ready: true };
      }
      return { pending: false, ready: false };
    })()`);
    if (st?.ready) {
      const saved = await captureDownload(
        p,
        async () => {
          await evalInFrame(p, "melody-stats-next", `(() => {
            for (const row of document.querySelectorAll('tr, .ant-table-row')) {
              if (!(row.innerText || '').includes(${JSON.stringify(token)})) continue;
              const btn = [...row.querySelectorAll('a, button, span')].find(el => (el.innerText || '').trim() === '下载');
              if (btn) { btn.click(); return true; }
            }
            return false;
          })()`);
        },
        ctx.rawDir,
        { log, ctx, filePrefix: token, timeoutMs: 240000 }
      );
      if (saved) {
        return { ...saved, dateRange: `${startYmd}~${endYmd}`, sourceTab: "p3 淘宝下载中心·订单下载" };
      }
    }
  }
  throw new Error(`淘宝订单下载轮询超时: ${token}`);
}

async function main() {
  const { ctx, log } = loadContext(STEP_ID);
  const { monthStartOfD1, D1 } = ctx.dates;
  const files = [];
  const errs = [];
  try {
    const space = await ensureTaskSpace(ctx.spaceName, log);
    const p = await acquireTab(space, 2, "melody.shop.ele.me", HOME_URL, log);
    await dismissPopups(p, log);
    await handleLoginIfNeeded(p, space, log);

    try { files.push(await downloadTaobaoBill(p, ctx, monthStartOfD1, D1, log)); }
    catch (e) { log(`BILL_ERR=${e.message}`); errs.push(`财务账单: ${e.message}`); }

    try { files.push(await downloadTaobaoOrders(p, ctx, monthStartOfD1, D1, log)); }
    catch (e) { log(`ORD_ERR=${e.message}`); errs.push(`订单下载: ${e.message}`); }

    writeStepResult(ctx, STEP_ID, {
      status: errs.length === 0 ? "成功" : (files.length ? "部分成功" : "失败"),
      sourceTab: "p3 淘宝账单+订单",
      dateRange: `${monthStartOfD1}~${D1}`,
      files,
      error: errs.join("; ") || undefined,
    });
  } catch (err) {
    log(`ERROR=${err.message}`);
    writeStepResult(ctx, STEP_ID, { status: "失败", sourceTab: "p3 淘宝账单+订单", files, error: err.message });
  }
}

main();
