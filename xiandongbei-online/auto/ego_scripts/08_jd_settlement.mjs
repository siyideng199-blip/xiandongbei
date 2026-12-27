/**
 * SOP 3.3 — 京东结算（财务·秒送账单下载·订单明细 zip）
 * 独立 TaskSpace 2 防干扰；抓 .dj-modal 内 s3.cn-north-1.jdcloud-oss.com 直链用 curl --noproxy '*' 下载，不解压
 */
import path from "node:path";
import {
  loadContext, writeStepResult, ensureTaskSpace, acquireTab, dismissPopups,
  handleLoginIfNeeded, mouseClickRect, curlDownload, sleep,
} from "./_common.mjs";

const STEP_ID = "08_jd_settlement";
const BILL_URL = "https://store.jddj.com/v3/financial/statement/newDownload";

async function main() {
  const { ctx, log } = loadContext(STEP_ID);
  const { monthStartOfD1, D1 } = ctx.dates;
  log(`DATES jd_settlement=${monthStartOfD1}~${D1}`);
  try {
    const space = await ensureTaskSpace(ctx.jdBillSpaceName, log);
    const p = await acquireTab(space, 0, "store.jddj.com", BILL_URL, log);
    await p.goto(BILL_URL);
    await sleep(3000);
    await dismissPopups(p, log);
    await handleLoginIfNeeded(p, space, log);
    await dismissPopups(p, log);

    // 选「订单明细」->「自定义」
    await p.evaluate(() => {
      const clickTxt = (t) => {
        const el = [...document.querySelectorAll("label, button, span, .el-radio-button")]
          .find((n) => (n.innerText || "").trim() === t && n.getBoundingClientRect().width > 0);
        if (el) el.click();
      };
      clickTxt("订单明细");
    });
    await sleep(800);
    await p.evaluate(() => {
      const el = [...document.querySelectorAll("label, button, span, .el-radio")]
        .find((n) => (n.innerText || "").trim() === "自定义" && n.getBoundingClientRect().width > 0);
      if (el) el.click();
    });
    await sleep(800);

    // 打开 Element UI 双月面板，必要时点 .arrow-left 回到目标月
    const edRect = await p.evaluate(() => {
      const ed = [...document.querySelectorAll(".el-date-editor")].find((el) => el.getBoundingClientRect().width > 0);
      if (!ed) return null;
      const r = ed.getBoundingClientRect();
      return { x: r.x, y: r.y, width: r.width, height: r.height };
    });
    if (!edRect) throw new Error("未找到可见 .el-date-editor");
    await mouseClickRect(p, edRect);
    await sleep(600);

    const targetYM = monthStartOfD1.slice(0, 7);
    const [tY, tM] = targetYM.split("-");
    const targetZh = `${tY} 年 ${Number(tM)} 月`;
    for (let i = 0; i < 6; i++) {
      const ok = await p.evaluate((zh) => {
        const hdrs = [...document.querySelectorAll(".el-date-range-picker__header")].map((h) => (h.innerText || "").trim());
        return hdrs.some((h) => h.includes(zh) || h.replace(/\s+/g, "") === zh.replace(/\s+/g, ""));
      }, targetZh);
      if (ok) break;
      await p.evaluate(() => {
        const btn = document.querySelector(".el-date-range-picker .el-picker-panel__icon-btn.arrow-left");
        if (btn) btn.click();
      });
      await sleep(350);
    }

    // 依次点击起止日期
    for (const ymd of [monthStartOfD1, D1]) {
      const dayNum = String(Number(ymd.slice(8, 10)));
      const ymZh = `${ymd.slice(0, 4)}年${Number(ymd.slice(5, 7))}月`;
      const rect = await p.evaluate(({ dayNum, ymZh }) => {
        const panels = [...document.querySelectorAll(".el-date-range-picker__content")];
        for (const panel of panels) {
          const h = (panel.querySelector(".el-date-range-picker__header")?.innerText || "").replace(/\s+/g, "");
          if (!h.includes(ymZh)) continue;
          const cell = [...panel.querySelectorAll("td.available")]
            .find((td) => (td.innerText || "").trim() === dayNum);
          if (cell) {
            const r = cell.getBoundingClientRect();
            return { x: r.x, y: r.y, width: r.width, height: r.height };
          }
        }
        return null;
      }, { dayNum, ymZh });
      if (!rect) throw new Error(`Element UI 日期面板未找到 ${ymd}`);
      await mouseClickRect(p, rect);
      await sleep(350);
    }

    // 必须点面板底部「确定」
    await p.evaluate(() => {
      const foot = document.querySelector(".el-picker-panel__footer");
      if (!foot) return;
      const btn = [...foot.querySelectorAll("button")].find((b) => (b.innerText || "").trim().includes("确定"));
      if (btn) btn.click();
    });
    await sleep(500);

    // 提交导出
    await p.evaluate(() => {
      const b = [...document.querySelectorAll("button")].find((el) => /导出|生成账单|下载/.test((el.innerText || "").trim()) && el.getBoundingClientRect().width > 0);
      if (b) b.click();
    });
    await sleep(6000);

    // reload 刷新状态列表，取最新一条状态=下载且账期最大的行；若失败（暂无数据）回退到上一个可下载行
    await p.goto(BILL_URL);
    await sleep(3500);
    await dismissPopups(p, log);

    const picked = await p.evaluate(() => {
      const rows = [...document.querySelectorAll("tr, .el-table__row")];
      const candidates = [];
      for (const row of rows) {
        const t = row.innerText || "";
        const dates = t.match(/20\d{2}-\d{2}-\d{2}/g) || [];
        const maxDate = dates.length ? dates.sort().slice(-1)[0] : "";
        const btn = [...row.querySelectorAll("a, button, span")].find((el) => (el.innerText || "").trim() === "下载");
        if (btn && !t.includes("失败") && !t.includes("暂无数据")) {
          const r = btn.getBoundingClientRect();
          if (r.width > 0 && r.height > 0) {
            candidates.push({ maxDate, text: t.slice(0, 120), rect: { x: r.x, y: r.y, width: r.width, height: r.height } });
          }
        }
      }
      candidates.sort((a, b) => (b.maxDate || "").localeCompare(a.maxDate || ""));
      return candidates[0] || null;
    });
    if (!picked) throw new Error("京东结算列表未找到可下载的账期记录");
    log(`JD_SETTLE_PICKED=京东结算至 ${picked.maxDate || "未知"}`);

    await mouseClickRect(p, picked.rect);
    await sleep(2000);

    // 从 .dj-modal 内提取 s3.cn-north-1.jdcloud-oss.com 直链
    const linkInfo = await p.evaluate(() => {
      const modal = document.querySelector(".dj-modal") || document.body;
      const a = [...modal.querySelectorAll("a[href]")]
        .find((el) => (el.getAttribute("href") || "").includes("s3.cn-north-1.jdcloud-oss.com") || /\.zip/i.test(el.getAttribute("href") || ""));
      return a ? { href: a.href, text: (a.innerText || "").trim() } : null;
    });
    if (!linkInfo?.href) throw new Error("未在 .dj-modal 中提取到 jdcloud-oss.com 下载直链");

    const fileName = `91521970_对账单下载_${(picked.maxDate || D1).replace(/-/g, "")}_全部.zip`;
    const outPath = path.join(ctx.rawDir, fileName);
    const saved = curlDownload(linkInfo.href, outPath, log);

    writeStepResult(ctx, STEP_ID, {
      status: "成功",
      sourceTab: "TaskSpace2 京东秒送财务下载",
      dateRange: `${monthStartOfD1}~${picked.maxDate || D1}`,
      files: [{
        ...saved,
        dateRange: `${monthStartOfD1}~${picked.maxDate || D1}`,
        sourceTab: "TaskSpace2 京东秒送财务下载",
        note: `京东结算至 ${picked.maxDate || D1}（保持 zip 原样不解压）`,
      }],
    });
  } catch (err) {
    log(`ERROR=${err.message}`);
    writeStepResult(ctx, STEP_ID, { status: "失败", sourceTab: "TaskSpace2 京东秒送财务下载", files: [], error: err.message });
  }
}

main();
