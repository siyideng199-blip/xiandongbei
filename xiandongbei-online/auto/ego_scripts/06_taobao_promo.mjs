/**
 * SOP 2.3 — 淘宝推广「分店消费记录」（当月1号~D-1）
 * 路径：淘系推广后台 店铺推广 -> 推广资金 -> 分店账户
 */
import {
  loadContext, writeStepResult, ensureTaskSpace, acquireTab, dismissPopups,
  handleLoginIfNeeded, captureDownload, closeCalendar, sleep,
} from "./_common.mjs";

const STEP_ID = "06_taobao_promo";
const HOME_URL = "https://melody.shop.ele.me/app/chain/90719599/home#app.chainshop.home";

async function main() {
  const { ctx, log } = loadContext(STEP_ID);
  const { monthStartOfD1, D1 } = ctx.dates;
  log(`DATES tb_promo=${monthStartOfD1}~${D1}`);
  try {
    const space = await ensureTaskSpace(ctx.spaceName, log);
    const p = await acquireTab(space, 2, "melody.shop.ele.me", HOME_URL, log);
    await dismissPopups(p, log);
    await handleLoginIfNeeded(p, space, log);

    // 导航到 店铺推广 -> 推广资金 -> 分店账户
    for (const label of ["店铺推广", "推广资金", "分店账户"]) {
      await p.evaluate((lbl) => {
        const el = [...document.querySelectorAll("a, span, div, li, button")]
          .find((n) => (n.innerText || "").trim() === lbl && n.getBoundingClientRect().width > 0);
        if (el) el.click();
      }, label);
      await sleep(1800);
    }
    await dismissPopups(p, log);

    // 设置日期范围 当月1号~D-1
    await p.evaluate(async ({ s, e }) => {
      const wait = (ms) => new Promise((r) => setTimeout(r, ms));
      const inp = document.querySelector('input[placeholder*="开始日期"], .ant-picker input, .cook-picker input');
      if (inp) {
        inp.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
        inp.click();
        await wait(600);
        for (const ymd of [s, e]) {
          const td = [...document.querySelectorAll(`td[title="${ymd}"]`)].find((x) => x.getBoundingClientRect().width > 0);
          if (td) { td.click(); await wait(350); }
        }
      }
    }, { s: monthStartOfD1, e: D1 });
    await closeCalendar(p);

    // 点「导出 / 导出分店消费记录」
    await p.evaluate(() => {
      const btns = [...document.querySelectorAll("button, a, span")].filter((el) => el.getBoundingClientRect().width > 0);
      const exact = btns.find((el) => (el.innerText || "").includes("分店消费记录") || (el.innerText || "").trim().includes("导出"));
      if (exact) exact.click();
    });
    await sleep(6000);

    // 进入下载中心 / 下载管理抓 aliyuncs 签名直链或等落盘
    const preferred = `分店消费记录_90719599_${monthStartOfD1}-${D1}.xlsx`;
    const deadline = Date.now() + (ctx.config.defaultPollSeconds || 240) * 1000;
    let saved = null;
    while (Date.now() < deadline) {
      const clicked = await p.evaluate(() => {
        const ref = [...document.querySelectorAll("button, a, span")].find((el) => (el.innerText || "").trim() === "刷新");
        if (ref) ref.click();
        const dlTab = [...document.querySelectorAll("a, span, div")].find((el) => (el.innerText || "").trim() === "下载管理" || (el.innerText || "").trim() === "下载中心");
        if (dlTab) dlTab.click();
        return true;
      });
      await sleep(3000);
      const ready = await p.evaluate(({ s, e }) => {
        const rows = [...document.querySelectorAll("tr, .ant-table-row")];
        for (const row of rows) {
          const t = row.innerText || "";
          if (!t.includes("分店消费记录") && !(t.includes(s) && t.includes(e))) continue;
          if (/生成中|排队|处理中/.test(t)) return false;
          const btn = [...row.querySelectorAll("a, button, span")].find((el) => (el.innerText || "").trim().includes("下载"));
          if (btn) return true;
        }
        return false;
      }, { s: monthStartOfD1, e: D1 });
      if (ready && clicked) {
        saved = await captureDownload(
          p,
          async () => {
            await p.evaluate(({ s, e }) => {
              for (const row of document.querySelectorAll("tr, .ant-table-row")) {
                const t = row.innerText || "";
                if (!t.includes("分店消费记录") && !(t.includes(s) && t.includes(e))) continue;
                const btn = [...row.querySelectorAll("a, button, span")].find((el) => (el.innerText || "").trim().includes("下载"));
                if (btn) { btn.click(); return true; }
              }
              return false;
            }, { s: monthStartOfD1, e: D1 });
          },
          ctx.rawDir,
          { log, ctx, preferredName: preferred, urlPattern: /aliyuncs\.com/i, filePrefix: "分店消费记录", timeoutMs: 120000 }
        );
        if (saved) break;
      }
      await sleep(5000);
    }
    if (!saved) throw new Error(`淘宝推广分店消费记录未落盘（${monthStartOfD1}~${D1}）`);

    writeStepResult(ctx, STEP_ID, {
      status: "成功",
      sourceTab: "p3 淘宝推广·分店账户",
      dateRange: `${monthStartOfD1}~${D1}`,
      files: [{ ...saved, dateRange: `${monthStartOfD1}~${D1}`, sourceTab: "p3 淘宝推广·分店账户", note: "含「汇总数据」sheet" }],
    });
  } catch (err) {
    log(`ERROR=${err.message}`);
    writeStepResult(ctx, STEP_ID, { status: "失败", sourceTab: "p3 淘宝推广·分店账户", dateRange: `${monthStartOfD1}~${D1}`, files: [], error: err.message });
  }
}

main();
