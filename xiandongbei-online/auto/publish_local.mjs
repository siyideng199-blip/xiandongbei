#!/usr/bin/env node
/**
 * 免 Git 独立发布脚本（Node 22+ 原生 fetch，零依赖）
 * 通过 GitHub Git Data API 原子提交 index.html + data/latest.json + 根跳转页，
 * 并轮询 GitHub Pages 构建完成。
 *
 * 读取 Token 顺序：process.env.GH_API_TOKEN -> auto/.env.local（绝不打印 Token）
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ONLINE_DIR = path.resolve(__dirname, "..");

function loadDotEnv(fp) {
  if (!fs.existsSync(fp)) return {};
  const out = {};
  for (const raw of fs.readFileSync(fp, "utf8").split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq <= 0) continue;
    const k = line.slice(0, eq).trim();
    let v = line.slice(eq + 1).trim();
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) {
      v = v.slice(1, -1);
    }
    out[k] = v;
  }
  return out;
}

function loadConfig() {
  const cfgPath = path.join(__dirname, "config.json");
  const exPath = path.join(__dirname, "config.example.json");
  if (fs.existsSync(cfgPath)) return JSON.parse(fs.readFileSync(cfgPath, "utf8"));
  if (fs.existsSync(exPath)) return JSON.parse(fs.readFileSync(exPath, "utf8"));
  return {};
}

const ROOT_REDIRECT_HTML = `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="UTF-8" />
  <meta http-equiv="refresh" content="0; url=./xiandongbei-online/" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>鲜东北经营指挥台 V6</title>
  <script>
    location.replace("./xiandongbei-online/" + location.search + location.hash);
  </script>
</head>
<body>
  <p>正在跳转至 <a href="./xiandongbei-online/">鲜东北经营指挥台 V6</a>…</p>
</body>
</html>
`;

async function apiRequest(base, token, method, endpoint, body = null) {
  const res = await fetch(`${base}${endpoint}`, {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
      "User-Agent": "xiandongbei-local-publisher/1.0",
      ...(body ? { "Content-Type": "application/json" } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  if (!res.ok) {
    throw new Error(`GitHub API ${method} ${endpoint} HTTP ${res.status}: ${text.slice(0, 400)}`);
  }
  return text ? JSON.parse(text) : {};
}

async function main() {
  const cfg = loadConfig();
  const envLocal = loadDotEnv(path.join(__dirname, ".env.local"));
  const token = (process.env.GH_API_TOKEN || envLocal.GH_API_TOKEN || "").trim();
  if (!token) {
    console.error("[PUBLISH] 缺少 GH_API_TOKEN（请运行 0_首次初始化配置.bat 写入 auto/.env.local）");
    process.exit(1);
  }
  const owner = cfg.githubOwner || "siyideng199-blip";
  const repo = cfg.githubRepo || "xiandongbei";
  const branch = cfg.githubBranch || "main";
  const apiBase = `https://api.github.com/repos/${owner}/${repo}`;
  const commitMsg = process.argv[2] || `data: local auto sync ${new Date().toISOString().slice(0, 10)}`;

  const indexPath = path.join(REPO_ONLINE_DIR, "index.html");
  const jsonPath = path.join(REPO_ONLINE_DIR, "data", "latest.json");
  if (!fs.existsSync(indexPath) || !fs.existsSync(jsonPath)) {
    throw new Error(`缺少待发布文件: ${indexPath} 或 ${jsonPath}`);
  }

  const files = [
    ["xiandongbei-online/index.html", fs.readFileSync(indexPath)],
    ["xiandongbei-online/data/latest.json", fs.readFileSync(jsonPath)],
    ["index.html", Buffer.from(ROOT_REDIRECT_HTML, "utf8")],
  ];

  const refData = await apiRequest(apiBase, token, "GET", `/git/ref/heads/${branch}`);
  const parentSha = refData.object.sha;
  const commitData = await apiRequest(apiBase, token, "GET", `/git/commits/${parentSha}`);
  const baseTreeSha = commitData.tree.sha;

  const treeEntries = [];
  for (const [repoPath, buf] of files) {
    const blob = await apiRequest(apiBase, token, "POST", "/git/blobs", {
      content: buf.toString("base64"),
      encoding: "base64",
    });
    console.log(`[PUBLISH] 上传 ${repoPath} (${buf.length} bytes) -> ${blob.sha.slice(0, 10)}`);
    treeEntries.push({ path: repoPath, mode: "100644", type: "blob", sha: blob.sha });
  }

  const newTree = await apiRequest(apiBase, token, "POST", "/git/trees", {
    base_tree: baseTreeSha,
    tree: treeEntries,
  });
  const newCommit = await apiRequest(apiBase, token, "POST", "/git/commits", {
    message: commitMsg,
    tree: newTree.sha,
    parents: [parentSha],
  });
  await apiRequest(apiBase, token, "PATCH", `/git/refs/heads/${branch}`, {
    sha: newCommit.sha,
    force: false,
  });
  console.log(`[PUBLISH] 已提交至 ${branch}: ${newCommit.sha}`);
  console.log(`[PUBLISH] 线上看板: https://${owner}.github.io/${repo}/xiandongbei-online/`);

  // 轮询 Pages 构建状态（最长 120 秒）
  const deadline = Date.now() + 120000;
  while (Date.now() < deadline) {
    const b = await apiRequest(apiBase, token, "GET", "/pages/builds/latest");
    const st = b?.status || "";
    const c = b?.commit || "";
    console.log(`[PAGES] commit=${c.slice(0, 10)} status=${st}`);
    if (c === newCommit.sha && st === "built") {
      console.log("[PAGES] 部署完成！");
      return;
    }
    if (c === newCommit.sha && (st === "errored" || st === "failed")) {
      throw new Error(`GitHub Pages 构建失败: ${JSON.stringify(b?.error || b)}`);
    }
    await new Promise((r) => setTimeout(r, 6000));
  }
  console.warn("[PAGES] 轮询超时，但提交已成功，请稍候 1 分钟刷新线上链接查看。");
}

main().catch((err) => {
  console.error("[PUBLISH][ERR]", err.message);
  process.exit(1);
});
