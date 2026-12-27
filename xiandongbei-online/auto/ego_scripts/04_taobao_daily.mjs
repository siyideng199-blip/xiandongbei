/**
 * SOP 2.1 — 淘宝闪购门店日明细（D-2~D-1）+ 商品销量（单日 D-1）
 * 页签：p3（downloadCenter -> 报表下载 -> 跨域 iframe melody-stats-next 孤立世界）
 */
import {
  loadContext, writeStepResult, ensureTaskSpace, acquireTab, dismissPopups,
  handleLoginIfNeeded, evalInFrame, captureDownload, closeCalendar, sleep,
} from "./_common.mjs";

const STEP_ID = "04_taobao_daily";
const DOWNLOAD_CENTER_URL = "https://melody.shop.ele.me/app/chain/90719599/downloadCenter#app.chainshop.downloadCenter";
const IFRAME_KEY = "melody-stats-next";

async function submitTaobaoReport(p, tabName, startYmd, endYmd, isProduct, log) {
  // 切换 tab（门店下载 / 商品下载）
  await evalInFrame(p, IFRAME_KEY, `(() => {
    const t = [...document.querySelectorAll('.ant-tabs-tab, [role="tab"], button, span')]
      .find(el => (el.innerText || '').trim() === ${JSON.stringify(tabName)} && el.getBoundingClientRect().width > 0);
    if (t) t.click();
    return !!t;
  })()`);
  await sleep(1200);

  if (isProduct) {
    // 筛选「按天」「全部门店」「全部」「全部」
    await evalInFrame(p, IFRAME_KEY, `(() => {
      const clickTxt = (txt) => {
        const el = [...document.querySelectorAll('.ant-radio-button-wrapper, label, button, span')]
          .find(n => (n.innerText || '').trim() === txt && n.getBoundingClientRect().width > 0);
        if (el) el.click();
      };
      clickTxt('按天');
      clickTxt('全部门店');
      return true;
    })()`);
    await sleep(600);
    // 将可见下拉中「订单类型/渠道」保持或选为「全部」
    await evalInFrame(p, IFRAME_KEY, `(() => {
      const sels = [...document.querySelectorAll('.ant-select')].filter(el => el.getBoundingClientRect().width > 0);
      return sels.length;
    })()`);
  } else {
    await evalInFrame(p, IFRAME_KEY, `(() => {
      const el = [...document.querySelectorAll('label, button, span, .ant-radio-wrapper')]
        .find(n => (n.innerText || '').trim() === '全部门店' && n.getBoundingClientRect().width > 0);
      if (el) el.click();
      return !!el;
    })()`);
    await sleep(500);
  }

  // 打开开始日期 / 结束日期并点击 td[title="YYYY-MM-DD"]
  const setDatesRes = await evalInFrame(p, IFRAME_KEY, `(async () => {
    const wait = (ms) => new Promise(r => setTimeout(r, ms));
    const sInp = document.querySelector('input[placeholder="开始日期"]');
    const eInp = document.querySelector('input[placeholder="结束日期"]');
    if (!sInp || !eInp) return { ok: false, reason: '未找到开始/结束日期输入框' };
    sInp.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
    sInp.click();
    await wait(500);
    const pick = async (ymd) => {
      const cell = [...document.querySelectorAll('td[title="' + ymd + '"]')]
        .find(td => td.getBoundingClientRect().width > 0 && !td.className.includes('disabled'));
      if (!cell) return false;
      cell.click();
      await wait(350);
      return true;
    };
    const ok1 = await pick(${JSON.stringify(startYmd)});
    if (!ok1) return { ok: false, reason: '未找到起始日期格 ' + ${JSON.stringify(startYmd)} };
    const ok2 = await pick(${JSON.stringify(endYmd)});
    if (!ok2) {
      eInp.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
      eInp.click();
      await wait(400);
      if (!(await pick(${JSON.stringify(endYmd)}))) {
        return { ok: false, reason: '未找到结束日期格 ' + ${JSON.stringify(endYmd)} };
      }
    }
    return { ok: true, start: sInp.value, end: eInp.value };
  })()`);
  await closeCalendar(p);
  log(`TAOBAO_DATES ${tabName}=${JSON.stringify(setDatesRes)}`);
  if (!setDatesRes?.ok) throw new Error(setDatesRes?.reason || "淘宝日期设置失败");
  if (setDatesRes.start !== startYmd || setDatesRes.end !== endYmd) {
    throw new Error(`淘宝日期校验失败: 期望 ${startYmd}~${endYmd}, 实际 ${setDatesRes.start}~${setDatesRes.end}`);
  }

  // 必须真勾上可见的「全选」（label.ant-checkbox-wrapper 文本=全选）
  const checkRes = await evalInFrame(p, IFRAME_KEY, `(() => {
    const lbs = [...document.querySelectorAll('label.ant-checkbox-wrapper')].filter(lb => {
      const t = (lb.innerText || '').trim();
      const r = lb.getBoundingClientRect();
      return t === '全选' && r.width > 0 && r.height > 0;
    });
    let checkedNow = 0;
    for (const lb of lbs) {
      const inp = lb.querySelector('input[type="checkbox"]');
      const isChecked = lb.classList.contains('ant-checkbox-wrapper-checked') || (inp && inp.checked);
      if (!isChecked) {
        if (inp) inp.click(); else lb.click();
      }
      checkedNow++;
    }
    const verified = lbs.every(lb => lb.classList.contains('ant-checkbox-wrapper-checked') || lb.querySelector('input')?.checked);
    return { found: lbs.length, checkedNow, verified };
  })()`);
  log(`TAOBAO_CHECKALL ${tabName}=${JSON.stringify(checkRes)}`);
  if (!checkRes?.found || !checkRes?.verified) {
    throw new Error(`淘宝「全选」校验未通过 (${tabName}): ${JSON.stringify(checkRes)}`);
  }

  // 点「下载数据」提交
  const sub = await evalInFrame(p, IFRAME_KEY, `(() => {
    const b = [...document.querySelectorAll('button')].find(el => (el.innerText || '').trim().replace(/\\s+/g,'') === '下载数据' && el.getBoundingClientRect().width > 0);
    if (!b) return false;
    b.click();
    return true;
  })()`);
  if (!sub) throw new Error(`未找到「下载数据」按钮 (${tabName})`);
  log(`SUBMITTED=${tabName} ${startYmd}~${endYmd}`);
}

async function pollDownloadManager(p, ctx, matchToken, startYmd, endYmd, sourceLabel, log) {
  await evalInFrame(p, IFRAME_KEY, `(() => {
    const t = [...document.querySelectorAll('.ant-tabs-tab')].find(el => (el.innerText || '').trim() === '下载管理');
    if (t) t.click();
    return !!t;
  })()`);
  const deadline = Date.now() + (ctx.config.defaultPollSeconds || 240) * 1000;
  while (Date.now() < deadline) {
    await sleep(5000);
    const ready = await evalInFrame(p, IFRAME_KEY, `(() => {
      const ref = [...document.querySelectorAll('button, a, span')].find(el => (el.innerText || '').trim() === '刷新');
      if (ref) ref.click();
      const rows = [...document.querySelectorAll('tr, .ant-table-row')];
      for (const row of rows) {
        const txt = row.innerText || '';
        if (!txt.includes(${JSON.stringify(matchToken)})) continue;
        if (/生成中|排队|处理中/.test(txt)) return { pending: true };
        const btn = [...row.querySelectorAll('a, button, span')].find(el => (el.innerText || '').trim() === '下载');
        if (btn) return { pending: false, found: true };
      }
      return { found: false };
    })()`);
    if (ready?.found && !ready?.pending) {
      const saved = await captureDownload(
        p,
        async () => {
          await evalInFrame(p, IFRAME_KEY, `(() => {
            const rows = [...document.querySelectorAll('tr, .ant-table-row')];
            for (const row of rows) {
              if (!(row.innerText || '').includes(${JSON.stringify(matchToken)})) continue;
              const btn = [...row.querySelectorAll('a, button, span')].find(el => (el.innerText || '').trim() === '下载');
              if (btn) { btn.click(); return true; }
            }
            return false;
          })()`);
        },
        ctx.rawDir,
        { log, ctx, filePrefix: matchToken, timeoutMs: 120000 }
      );
      if (saved) return { ...saved, dateRange: `${startYmd}~${endYmd}`, sourceTab: sourceLabel };
    }
  }
  throw new Error(`下载管理轮询超时: ${matchToken}`);
}

async function main() {
  const { ctx, log } = loadContext(STEP_ID);
  const { D1, D2, compactD1, compactD2 } = ctx.dates;
  const files = [];
  try {
    const space = await ensureTaskSpace(ctx.spaceName, log);
    const p = await acquireTab(space, 2, "melody.shop.ele.me", DOWNLOAD_CENTER_URL, log);
    await dismissPopups(p, log);
    await handleLoginIfNeeded(p, space, log);
    await p.goto(DOWNLOAD_CENTER_URL);
    await sleep(3000);
    await p.evaluate(() => {
      const tab = [...document.querySelectorAll('[role="tab"], .ant-tabs-tab, div, button')].find((el) => (el.innerText || "").trim() === "报表下载" && el.getBoundingClientRect().width > 0);
      if (tab) tab.click();
    });
    await sleep(3000);

    await submitTaobaoReport(p, "门店下载", D2, D1, false, log);
    await submitTaobaoReport(p, "商品下载", D1, D1, true, log);
    await sleep(12000);

    files.push(await pollDownloadManager(p, ctx, `门店下载_${compactD2}至${compactD1}`, D2, D1, "p3 淘宝下载中心·门店", log));
    files.push(await pollDownloadManager(p, ctx, `商品下载_${compactD1}至${compactD1}`, D1, D1, "p3 淘宝下载中心·商品", log));

    writeStepResult(ctx, STEP_ID, { status: "成功", sourceTab: "p3 淘宝下载中心", dateRange: `${D2}~${D1}`, files });
  } catch (err) {
    log(`ERROR=${err.message}`);
    writeStepResult(ctx, STEP_ID, { status: files.length ? "部分成功" : "失败", sourceTab: "p3 淘宝下载中心", files, error: err.message });
  }
}

main();
