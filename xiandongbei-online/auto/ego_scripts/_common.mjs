/**
 * 鲜东北每日自动下载（方案 3）— 公共基础库
 * 严格遵循 SOP 第 0 节：
 *   - 独立进程运行，通过 process.env.XDB_CTX 读取 run_context.json
 *   - 日志追加写到 daily-YYYYMMDD/<stepId>.log，并输出 DATES/SAVED/SIZE
 *   - 统一视口 Emulation.setDeviceMetricsOverride(1680x1000)
 *   - 跨域 iframe 必须通过 Page.getFrameTree -> Page.createIsolatedWorld -> Runtime.evaluate
 *   - 日期控件采用真实坐标 mouse.click 并回读校验
 *   - 下载优先 waitForEvent("download")+saveAs，兜底 Network.enable 抓直链 + curl --noproxy '*'
 */
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { execFileSync } from "node:child_process";

export function loadContext(stepId) {
  const ctxPath = process.env.XDB_CTX;
  if (!ctxPath || !fs.existsSync(ctxPath)) {
    throw new Error(`[${stepId}] 缺少 XDB_CTX 上下文文件路径`);
  }
  const ctx = JSON.parse(fs.readFileSync(ctxPath, "utf8"));
  fs.mkdirSync(ctx.dailyDir, { recursive: true });
  fs.mkdirSync(ctx.rawDir, { recursive: true });
  const logFile = path.join(ctx.dailyDir, `${stepId}.log`);
  const log = (msg) => {
    const ts = new Date().toISOString();
    const line = `[${ts}] [${stepId}] ${msg}\n`;
    fs.appendFileSync(logFile, line, "utf8");
    process.stdout.write(line);
  };
  return { ctx, log, logFile };
}

export function writeStepResult(ctx, stepId, result) {
  const out = {
    stepId,
    finishedAt: new Date().toISOString(),
    ...result,
  };
  const fp = path.join(ctx.dailyDir, `${stepId}.result.json`);
  fs.writeFileSync(fp, JSON.stringify(out, null, 2), "utf8");
  return out;
}

export function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

export function ymdToCompact(ymd) {
  return String(ymd || "").replace(/-/g, "");
}

export function addDaysYmd(ymd, delta) {
  const [y, m, d] = ymd.split("-").map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + delta));
  const yy = dt.getUTCFullYear();
  const mm = String(dt.getUTCMonth() + 1).padStart(2, "0");
  const dd = String(dt.getUTCDate()).padStart(2, "0");
  return `${yy}-${mm}-${dd}`;
}

export function getBeijingDates(overrideD) {
  let D = overrideD;
  if (!D) {
    // Asia/Shanghai (UTC+8)
    const fmt = new Intl.DateTimeFormat("en-CA", {
      timeZone: "Asia/Shanghai",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    });
    D = fmt.format(new Date());
  }
  const D1 = addDaysYmd(D, -1);
  const D2 = addDaysYmd(D, -2);
  const monthStartOfD = `${D.slice(0, 7)}-01`;
  // 跨月首日（如 1月1日）昨天 D1 仍属于上月，月度表需按 D1 所在月的 1 号起步
  const monthStartOfD1 = `${D1.slice(0, 7)}-01`;
  return {
    D,
    D1,
    D2,
    monthStartOfD,
    monthStartOfD1,
    compactD: ymdToCompact(D),
    compactD1: ymdToCompact(D1),
    compactD2: ymdToCompact(D2),
    compactMonthStartD: ymdToCompact(monthStartOfD),
    compactMonthStartD1: ymdToCompact(monthStartOfD1),
  };
}

/**
 * 将日期区间切分为每段不超过 maxDays 天（含首尾）的连续分段，不漏日不重叠
 */
export function splitDateRanges(startYmd, endYmd, maxDays = 15) {
  if (!startYmd || !endYmd || startYmd > endYmd) return [];
  const step = Math.max(1, Number(maxDays) || 15);
  const out = [];
  let cur = startYmd;
  while (cur <= endYmd) {
    let segEnd = addDaysYmd(cur, step - 1);
    if (segEnd > endYmd) segEnd = endYmd;
    out.push({ start: cur, end: segEnd });
    cur = addDaysYmd(segEnd, 1);
  }
  return out;
}

/**
 * 保留 OSS 签名 query 参数，仅对 URL pathname 中的中文/特殊字符做 percent-encode
 */
export function encodeUrlPath(rawUrl) {
  const s = String(rawUrl || "").trim();
  if (!s) return s;
  try {
    const qIdx = s.indexOf("?");
    const basePart = qIdx >= 0 ? s.slice(0, qIdx) : s;
    const queryPart = qIdx >= 0 ? s.slice(qIdx) : "";
    const m = basePart.match(/^(https?:\/\/[^/]+)(\/.*)?$/i);
    if (!m) return s;
    const origin = m[1];
    const pathname = m[2] || "/";
    const encodedPath = pathname
      .split("/")
      .map((seg) => {
        if (!seg) return "";
        try {
          return encodeURIComponent(decodeURIComponent(seg));
        } catch {
          return encodeURIComponent(seg);
        }
      })
      .join("/");
    return origin + encodedPath + queryPart;
  } catch {
    return s;
  }
}

export function sanitizeFilename(name) {
  return String(name || "download.bin")
    .replace(/[<>:"/\\|?*\x00-\x1f]/g, "_")
    .replace(/\s+/g, " ")
    .trim() || "download.bin";
}

export function getCandidateDownloadDirs(ctx) {
  const dirs = [];
  if (ctx?.config?.browserDownloadDir) dirs.push(ctx.config.browserDownloadDir);
  if (ctx?.rawDir) dirs.push(ctx.rawDir);
  dirs.push(path.join(os.homedir(), "Downloads"));
  return [...new Set(dirs)].filter((d) => {
    try { return fs.existsSync(d); } catch { return false; }
  });
}

export function isTempFile(name) {
  const n = String(name || "");
  return n.startsWith("~$") || /\.(crdownload|part|tmp)$/i.test(n);
}

export function verifySavedFile(filePath, log) {
  if (!filePath || !fs.existsSync(filePath)) return null;
  const st = fs.statSync(filePath);
  if (!st.isFile() || st.size <= 0) return null;
  const info = {
    path: filePath,
    name: path.basename(filePath),
    size: st.size,
    mtime: st.mtime.toISOString(),
  };
  if (log) log(`SAVED=${info.name} SIZE=${info.size}`);
  return info;
}

export function curlDownload(rawUrl, outPath, log) {
  const safeUrl = encodeUrlPath(rawUrl);
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  if (log) log(`CURL_DOWNLOAD -> ${path.basename(outPath)}`);
  execFileSync("curl", ["--noproxy", "*", "-fSL", "-m", "600", "-o", outPath, safeUrl], {
    stdio: "pipe",
  });
  const ok = verifySavedFile(outPath, log);
  if (!ok) throw new Error(`curl 下载结果为空: ${outPath}`);
  return ok;
}

export function countCsvLines(filePath) {
  try {
    if (!filePath || !fs.existsSync(filePath)) return null;
    if (!/\.(csv|tsv|txt)$/i.test(filePath)) return null;
    const st = fs.statSync(filePath);
    if (st.size > 120 * 1024 * 1024) return null; // 超大订单表跳过全量内存计数
    const buf = fs.readFileSync(filePath);
    let lines = 0;
    for (let i = 0; i < buf.length; i++) if (buf[i] === 10) lines++;
    return Math.max(0, lines - 1);
  } catch {
    return null;
  }
}

// ==================== ego-browser 运行时辅助 ====================

export async function ensureTaskSpace(name, log) {
  if (typeof globalThis.taskSpace !== "function") {
    throw new Error("未检测到 ego-browser 的 taskSpace() API，请通过 ego-browser.exe nodejs -e 方式运行");
  }
  const space = await globalThis.taskSpace(name);
  const meta = {
    spaceId: space?.spaceId ?? space?.id ?? "unknown",
    ownership: space?.ownership ?? "agent",
  };
  if (log) log(`TASKSPACE=${name} spaceId=${meta.spaceId} ownership=${meta.ownership}`);
  return space;
}

export async function acquireTab(space, slotIndex, hostSubstr, fallbackUrl, log) {
  let pages = [];
  try {
    if (typeof space.pages === "function") pages = await space.pages();
    else if (Array.isArray(space.pages)) pages = space.pages;
  } catch {}
  let page = pages.find((pg) => {
    try {
      const u = typeof pg.url === "function" ? pg.url() : pg.url;
      return hostSubstr && String(u || "").includes(hostSubstr);
    } catch { return false; }
  });
  if (!page && pages[slotIndex]) page = pages[slotIndex];
  if (!page) {
    if (typeof space.newPage === "function") page = await space.newPage();
    else if (typeof space.page === "function") page = await space.page();
    else throw new Error(`无法获取页签槽位 ${slotIndex}`);
  }
  await setupViewport(page);
  if (fallbackUrl) {
    let cur = "";
    try { cur = typeof page.url === "function" ? await page.url() : String(page.url || ""); } catch {}
    if (!hostSubstr || !cur.includes(hostSubstr)) {
      if (log) log(`GOTO=${fallbackUrl}`);
      await page.goto(fallbackUrl, { waitUntil: "domcontentloaded", timeout: 60000 }).catch(async () => {
        await page.goto(fallbackUrl).catch(() => {});
      });
      await sleep(2500);
    }
  }
  return page;
}

export async function setupViewport(p, width = 1680, height = 1000) {
  if (typeof p.cdp === "function") {
    await p.cdp("Emulation.setDeviceMetricsOverride", {
      width,
      height,
      deviceScaleFactor: 1,
      mobile: false,
    }).catch(() => {});
  }
}

export async function dismissPopups(p, log) {
  const res = await p.evaluate(() => {
    const labels = ["取消", "关闭", "知道了", "我知道了", "稍后再说", "跳过", "暂不"];
    const roots = [
      ...document.querySelectorAll(
        ".jd-overlay-message-box, .dj-modal, .el-dialog, .ant-modal, [role='dialog'], .roo-modal, .modal"
      ),
    ];
    let clicked = 0;
    for (const root of roots) {
      const r = root.getBoundingClientRect();
      if (!r || r.width === 0 || r.height === 0) continue;
      const btns = [...root.querySelectorAll("button, a, span[role='button']")];
      for (const b of btns) {
        const txt = (b.innerText || b.textContent || "").trim();
        if (labels.some((lb) => txt === lb || (lb.length >= 3 && txt.includes(lb)))) {
          const br = b.getBoundingClientRect();
          if (br.width > 0 && br.height > 0) {
            b.click();
            clicked++;
            break;
          }
        }
      }
    }
    return clicked;
  }).catch(() => 0);
  if (res > 0 && log) log(`DISMISSED_POPUPS=${res}`);
  return res;
}

export async function handleLoginIfNeeded(p, space, log) {
  const state = await p.evaluate(() => {
    const u = location.href;
    const t = (document.body?.innerText || "").slice(0, 600);
    const hasPwd = !!document.querySelector('input[type="password"]');
    const isLoginUrl = /\/login|passport|signin/i.test(u);
    const hasCaptcha = /验证码|滑块|安全验证|人机验证/.test(t);
    return { url: u, isLogin: isLoginUrl || hasPwd, hasCaptcha };
  }).catch(() => ({ url: "", isLogin: false, hasCaptcha: false }));

  if (!state.isLogin) return { ok: true };
  if (state.hasCaptcha) {
    if (log) log(`LOGIN_CAPTCHA_DETECTED url=${state.url}`);
    if (typeof space?.takeOverTaskSpace === "function") {
      await space.takeOverTaskSpace("检测到验证码，请完成登录后继续").catch(() => {});
      await sleep(10000);
    }
    throw new Error(`登录态过期且出现验证码，请人工登录: ${state.url}`);
  }
  // 尝试点击预填账号的登录按钮一次
  const clicked = await p.evaluate(() => {
    const btns = [...document.querySelectorAll("button, input[type='submit']")];
    for (const b of btns) {
      const txt = (b.innerText || b.value || "").trim();
      if (/^登\s*录$/.test(txt)) { b.click(); return true; }
    }
    return false;
  }).catch(() => false);
  if (clicked) {
    if (log) log(`AUTO_CLICKED_PREFILLED_LOGIN url=${state.url}`);
    await sleep(5000);
  }
  const stillLogin = await p.evaluate(() => /\/login|passport|signin/i.test(location.href) || !!document.querySelector('input[type="password"]')).catch(() => true);
  if (stillLogin) {
    throw new Error(`登录态已过期，请人工登录后重跑: ${state.url}`);
  }
  return { ok: true };
}

export async function closeCalendar(p) {
  if (p.keyboard && typeof p.keyboard.press === "function") {
    await p.keyboard.press("Escape").catch(() => {});
  }
  await p.mouse.click(20, 20).catch(() => {});
  await sleep(300);
}

export async function mouseClickRect(p, rect) {
  if (!rect || rect.width <= 0 || rect.height <= 0) {
    throw new Error("无效点击坐标矩形");
  }
  const x = Math.round(rect.x + rect.width / 2);
  const y = Math.round(rect.y + rect.height / 2);
  await p.mouse.click(x, y);
  return { x, y };
}

function flattenFrames(node, out = []) {
  if (!node) return out;
  if (node.frame) out.push(node.frame);
  if (Array.isArray(node.childFrames)) {
    for (const ch of node.childFrames) flattenFrames(ch, out);
  }
  return out;
}

export async function findFrameByUrl(p, urlSubstr) {
  const tree = await p.cdp("Page.getFrameTree", {});
  const frames = flattenFrames(tree?.frameTree, []);
  return frames.find((f) => String(f.url || "").includes(urlSubstr)) || null;
}

/**
 * 跨域 iframe 孤立世界执行 JS（SOP 0.4）
 */
export async function evalInFrame(p, urlSubstr, expression) {
  const frame = await findFrameByUrl(p, urlSubstr);
  if (!frame) throw new Error(`未找到匹配 iframe: ${urlSubstr}`);
  const iso = await p.cdp("Page.createIsolatedWorld", {
    frameId: frame.id,
    worldName: "xdb_auto_world",
    grantUniveralAccess: true,
  });
  const res = await p.cdp("Runtime.evaluate", {
    expression,
    contextId: iso.executionContextId,
    returnByValue: true,
    awaitPromise: true,
  });
  if (res?.exceptionDetails) {
    throw new Error(`iframe 执行异常 (${urlSubstr}): ${res.exceptionDetails.text || JSON.stringify(res.exceptionDetails)}`);
  }
  return res?.result?.value;
}

function snapshotDirs(dirs) {
  const map = new Map();
  for (const d of dirs) {
    try {
      for (const fn of fs.readdirSync(d)) {
        if (isTempFile(fn)) continue;
        const fp = path.join(d, fn);
        const st = fs.statSync(fp);
        if (st.isFile()) map.set(fp, { size: st.size, mtimeMs: st.mtimeMs });
      }
    } catch {}
  }
  return map;
}

/**
 * 三层兜底捕获下载落盘：
 *   1. p.waitForEvent("download") + saveAs
 *   2. Network.enable + p.events() 捕获 OSS / aliyuncs / jdcloud 签名直链 -> curl 下载
 *   3. 监听浏览器默认下载目录新出现的稳定非临时文件并拷贝至 destDir
 */
export async function captureDownload(p, triggerAsync, destDir, opts = {}) {
  const {
    log,
    ctx,
    preferredName = "",
    urlPattern = /aliyuncs\.com|jdcloud-oss\.com|meituan\.net|sankuai\.com|ele\.me.*download|\.csv\?|\.xlsx\?|\.zip\?/i,
    timeoutMs = 120000,
    filePrefix = "",
  } = opts;

  fs.mkdirSync(destDir, { recursive: true });
  const watchDirs = getCandidateDownloadDirs(ctx);
  const before = snapshotDirs(watchDirs);
  const capturedUrls = [];

  if (typeof p.cdp === "function") {
    await p.cdp("Network.enable", {}).catch(() => {});
  }

  let stopEvents = false;
  const eventLoop = (async () => {
    if (typeof p.events !== "function") return;
    try {
      for await (const ev of p.events()) {
        if (stopEvents) break;
        const reqUrl = ev?.params?.request?.url || ev?.params?.response?.url || "";
        if (reqUrl && urlPattern.test(reqUrl)) {
          capturedUrls.push(reqUrl);
          if (log) log(`CAPTURED_NET_URL=${reqUrl.slice(0, 140)}...`);
        }
      }
    } catch {}
  })();

  let dlPromise = null;
  if (typeof p.waitForEvent === "function") {
    dlPromise = p.waitForEvent("download", { timeout: timeoutMs }).catch(() => null);
  }

  await triggerAsync();

  // 1) 优先 waitForEvent("download")
  const deadline = Date.now() + timeoutMs;
  if (dlPromise) {
    const dl = await Promise.race([
      dlPromise,
      sleep(Math.min(timeoutMs, 25000)).then(() => "PENDING"),
    ]);
    if (dl && dl !== "PENDING") {
      const suggested = sanitizeFilename(
        preferredName || (typeof dl.suggestedFilename === "function" ? dl.suggestedFilename() : "") || "export.bin"
      );
      const outPath = path.join(destDir, suggested);
      if (typeof dl.saveAs === "function") {
        await dl.saveAs(outPath);
      } else if (typeof dl.path === "function") {
        const src = await dl.path();
        if (src && fs.existsSync(src)) fs.copyFileSync(src, outPath);
      }
      stopEvents = true;
      const ok = verifySavedFile(outPath, log);
      if (ok) return ok;
    }
  }

  // 2) 轮询抓到的 OSS 直链 + 浏览器下载目录新文件
  while (Date.now() < deadline) {
    if (capturedUrls.length > 0) {
      const url = capturedUrls[capturedUrls.length - 1];
      let baseName = preferredName;
      if (!baseName) {
        try {
          const uo = new URL(url);
          baseName = decodeURIComponent(path.basename(uo.pathname));
        } catch {
          baseName = "export.bin";
        }
      }
      const outPath = path.join(destDir, sanitizeFilename(baseName));
      try {
        stopEvents = true;
        const ok = curlDownload(url, outPath, log);
        return ok;
      } catch (e) {
        if (log) log(`CURL_RETRY_ERR=${e.message}`);
      }
    }

    const nowSnap = snapshotDirs(watchDirs);
    for (const [fp, st] of nowSnap.entries()) {
      const prev = before.get(fp);
      const bn = path.basename(fp);
      if (filePrefix && !bn.includes(filePrefix)) continue;
      if (!prev || st.mtimeMs > prev.mtimeMs + 500 || st.size !== prev.size) {
        if (st.size <= 0) continue;
        // 等 1.5s 确认大小稳定
        await sleep(1500);
        const st2 = fs.statSync(fp);
        if (st2.size === st.size && st2.size > 0) {
          const target = path.join(destDir, sanitizeFilename(preferredName || bn));
          if (path.resolve(fp) !== path.resolve(target)) {
            fs.copyFileSync(fp, target);
          }
          stopEvents = true;
          const ok = verifySavedFile(target, log);
          if (ok) return ok;
        }
      }
    }
    await sleep(1500);
  }

  stopEvents = true;
  await Promise.race([eventLoop, sleep(200)]);
  return null;
}
