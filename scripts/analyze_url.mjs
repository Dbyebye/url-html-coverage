#!/usr/bin/env node
/**
 * url-html-coverage: Analyze any URL using headless Chrome CDP.
 * Outputs:
 *   - page_raw.html        (original server response HTML)
 *   - page_rendered.html   (DOM outerHTML after JS execution)
 *   - expanded_all.css     (all loaded stylesheets + inline styles expanded in order)
 *   - used_only.css        (only CSS byte ranges actually used on the page)
 *   - coverage_data.json   (structured CSS & JS coverage metrics)
 *   - coverage_report.md   (Markdown summary + file-by-file breakdown)
 *   - coverage_report.html (interactive visual report)
 */

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

function parseArgs(argv) {
  const opts = {
    url: '',
    out: '',
    width: 1440,
    height: 900,
    wait: 2000,
    scroll: true,
    timeout: 45000,
  };
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--') && !opts.url) {
      opts.url = a;
    } else if (a === '--out' && argv[i + 1]) {
      opts.out = argv[++i];
    } else if (a === '--viewport' && argv[i + 1]) {
      const [w, h] = argv[++i].split('x').map(Number);
      if (w > 0 && h > 0) { opts.width = w; opts.height = h; }
    } else if (a === '--mobile') {
      opts.width = 390; opts.height = 844;
    } else if (a === '--wait' && argv[i + 1]) {
      opts.wait = Number(argv[++i]) || 2000;
    } else if (a === '--no-scroll') {
      opts.scroll = false;
    } else if (a === '--timeout' && argv[i + 1]) {
      opts.timeout = Number(argv[++i]) || 45000;
    }
  }
  if (!opts.url) {
    console.error('Usage: node analyze_url.mjs <url> [--out <dir>] [--viewport 1440x900|--mobile] [--wait 2000] [--no-scroll]');
    process.exit(1);
  }
  if (!opts.out) {
    const u = new URL(opts.url);
    const slug = (u.hostname + u.pathname).replace(/[^a-zA-Z0-9_-]+/g, '_').replace(/^_|_$/g, '').slice(0, 60) || 'page';
    const ts = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
    opts.out = path.resolve(process.cwd(), 'coverage_reports', `${slug}_${ts}`);
  } else {
    opts.out = path.resolve(opts.out);
  }
  return opts;
}

function findChrome() {
  const candidates = [
    process.env.CHROME_PATH,
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Chromium.app/Contents/MacOS/Chromium',
    '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
  ].filter(Boolean);
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  throw new Error('Chrome/Chromium binary not found. Set CHROME_PATH environment variable.');
}

function launchChrome(chromePath, userDataDir, width, height) {
  return new Promise((resolve, reject) => {
    const args = [
      '--headless=new',
      '--disable-gpu',
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-background-networking',
      '--disable-sync',
      `--window-size=${width},${height}`,
      `--user-data-dir=${userDataDir}`,
      '--remote-debugging-port=0',
      'about:blank',
    ];
    const proc = spawn(chromePath, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let stderr = '';
    const timer = setTimeout(() => {
      proc.kill('SIGKILL');
      reject(new Error(`Timed out waiting for Chrome DevTools endpoint.\n${stderr}`));
    }, 15000);

    proc.stderr.on('data', (chunk) => {
      stderr += chunk.toString();
      const m = stderr.match(/DevTools listening on (ws:\/\/[^\s]+)/);
      if (m) {
        clearTimeout(timer);
        const wsUrl = m[1];
        const port = Number(new URL(wsUrl).port);
        resolve({ proc, wsUrl, port });
      }
    });
    proc.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    proc.on('exit', (code) => {
      if (!stderr.includes('DevTools listening on')) {
        clearTimeout(timer);
        reject(new Error(`Chrome exited early (${code}): ${stderr}`));
      }
    });
  });
}

class CDPClient {
  constructor(wsUrl) {
    this.wsUrl = wsUrl;
    this.nextId = 1;
    this.pending = new Map();
    this.listeners = new Map();
  }
  async connect() {
    this.ws = new WebSocket(this.wsUrl);
    await new Promise((resolve, reject) => {
      this.ws.addEventListener('open', resolve, { once: true });
      this.ws.addEventListener('error', reject, { once: true });
    });
    this.ws.addEventListener('message', (evt) => {
      const msg = JSON.parse(typeof evt.data === 'string' ? evt.data : Buffer.from(evt.data).toString('utf8'));
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) reject(new Error(`${msg.error.message} (code ${msg.error.code})`));
        else resolve(msg.result);
      } else if (msg.method) {
        const handlers = this.listeners.get(msg.method) || [];
        for (const fn of handlers) fn(msg.params);
      }
    });
  }
  send(method, params = {}) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }
  on(method, fn) {
    if (!this.listeners.has(method)) this.listeners.set(method, []);
    this.listeners.get(method).push(fn);
  }
  waitFor(method, timeoutMs = 30000) {
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error(`Timeout waiting for ${method}`)), timeoutMs);
      const handler = (params) => {
        clearTimeout(t);
        const list = this.listeners.get(method) || [];
        const idx = list.indexOf(handler);
        if (idx >= 0) list.splice(idx, 1);
        resolve(params);
      };
      this.on(method, handler);
    });
  }
  close() {
    try { this.ws.close(); } catch {}
  }
}

function mergeRanges(ranges) {
  if (!ranges.length) return [];
  const sorted = ranges
    .filter((r) => r.end > r.start)
    .sort((a, b) => a.start - b.start || a.end - b.end);
  if (!sorted.length) return [];
  const merged = [{ start: sorted[0].start, end: sorted[0].end }];
  for (let i = 1; i < sorted.length; i++) {
    const prev = merged[merged.length - 1];
    const cur = sorted[i];
    if (cur.start <= prev.end) {
      if (cur.end > prev.end) prev.end = cur.end;
    } else {
      merged.push({ start: cur.start, end: cur.end });
    }
  }
  return merged;
}

function fmtBytes(b) {
  if (b >= 1024 * 1024) return `${(b / (1024 * 1024)).toFixed(2)} MB`;
  if (b >= 1024) return `${(b / 1024).toFixed(1)} KB`;
  return `${b} B`;
}

function pct(used, total) {
  if (!total) return '0.0%';
  return `${((used / total) * 100).toFixed(1)}%`;
}

function escapeHtml(s) {
  return String(s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function buildMarkdownReport(data) {
  const { meta, htmlStats, summary, cssFiles, jsFiles } = data;
  const lines = [];
  lines.push(`# 页面 HTML 与 CSS/JS 覆盖率报告`);
  lines.push('');
  lines.push(`- **目标网址**：${meta.url}`);
  lines.push(`- **抓取时间**：${meta.timestamp}`);
  lines.push(`- **视口尺寸**：${meta.viewport}`);
  lines.push(`- **输出目录**：\`${meta.outDir}\``);
  lines.push('');
  lines.push(`## 一、核心总览`);
  lines.push('');
  lines.push(`| 指标 | 数值 | 说明 |`);
  lines.push(`| --- | ---: | --- |`);
  lines.push(`| 原始响应 HTML 体积 | **${fmtBytes(htmlStats.rawBytes)}** (${htmlStats.rawBytes.toLocaleString()} B) | \`page_raw.html\` |`);
  lines.push(`| 渲染后 DOM HTML 体积 | **${fmtBytes(htmlStats.renderedBytes)}** (${htmlStats.renderedBytes.toLocaleString()} B) | \`page_rendered.html\` |`);
  lines.push(`| 首个 \`<h1>\` 字节偏移 | **${htmlStats.h1OffsetBytes >= 0 ? fmtBytes(htmlStats.h1OffsetBytes) : '未找到'}** | Googlebot 索引截断线 2 MB |`);
  lines.push(`| CSS 样式表数量 | **${summary.css.count}** | 含外链与内联 \`<style>\` |`);
  lines.push(`| CSS 总大小 / 已用 / 未用 | **${fmtBytes(summary.css.totalBytes)}** / ${fmtBytes(summary.css.usedBytes)} / ${fmtBytes(summary.css.unusedBytes)} | 使用率 **${pct(summary.css.usedBytes, summary.css.totalBytes)}**（冗余 **${pct(summary.css.unusedBytes, summary.css.totalBytes)}**） |`);
  lines.push(`| JS 脚本数量 | **${summary.js.count}** | 含外链与内联 \`<script>\` |`);
  lines.push(`| JS 总大小 / 已用 / 未用 | **${fmtBytes(summary.js.totalBytes)}** / ${fmtBytes(summary.js.usedBytes)} / ${fmtBytes(summary.js.unusedBytes)} | 使用率 **${pct(summary.js.usedBytes, summary.js.totalBytes)}**（冗余 **${pct(summary.js.unusedBytes, summary.js.totalBytes)}**） |`);
  lines.push('');

  const zeroCss = cssFiles.filter((f) => f.usedBytes === 0 && f.totalBytes > 0);
  if (zeroCss.length) {
    lines.push(`> **零使用率 CSS（${zeroCss.length} 个，可直接评估移除）**：共占 **${fmtBytes(zeroCss.reduce((a, b) => a + b.totalBytes, 0))}**`);
    lines.push('');
  }

  lines.push(`## 二、CSS 覆盖率明细（按未使用字节降序）`);
  lines.push('');
  lines.push(`| # | 来源 | 总大小 | 已用 | 未用 | 使用率 |`);
  lines.push(`| ---: | --- | ---: | ---: | ---: | ---: |`);
  cssFiles.forEach((f, idx) => {
    lines.push(`| ${idx + 1} | \`${f.label}\` | ${fmtBytes(f.totalBytes)} | ${fmtBytes(f.usedBytes)} | ${fmtBytes(f.unusedBytes)} | ${pct(f.usedBytes, f.totalBytes)} |`);
  });
  lines.push('');

  lines.push(`## 三、JS 覆盖率明细（按未使用字节降序，Top 40）`);
  lines.push('');
  lines.push(`| # | 来源 | 总大小 | 已用 | 未用 | 使用率 |`);
  lines.push(`| ---: | --- | ---: | ---: | ---: | ---: |`);
  jsFiles.slice(0, 40).forEach((f, idx) => {
    lines.push(`| ${idx + 1} | \`${f.label}\` | ${fmtBytes(f.totalBytes)} | ${fmtBytes(f.usedBytes)} | ${fmtBytes(f.unusedBytes)} | ${pct(f.usedBytes, f.totalBytes)} |`);
  });
  lines.push('');

  lines.push(`## 四、产物清单`);
  lines.push('');
  lines.push(`- \`page_raw.html\` — 服务端原始响应 HTML`);
  lines.push(`- \`page_rendered.html\` — 浏览器渲染后完整 DOM HTML`);
  lines.push(`- \`expanded_all.css\` — 按加载顺序展开的全部 CSS 源码（带来源头注释）`);
  lines.push(`- \`used_only.css\` — 仅包含当前页面实际命中规则的精简 CSS`);
  lines.push(`- \`coverage_report.html\` — 可视化覆盖率交互报告（浏览器直接打开）`);
  lines.push(`- \`coverage_data.json\` — 完整结构化 JSON 数据`);
  lines.push('');
  return lines.join('\n');
}

function buildHtmlReport(data) {
  const { meta, htmlStats, summary, cssFiles, jsFiles } = data;
  const rows = [
    ...cssFiles.map((f) => ({ ...f, type: 'CSS' })),
    ...jsFiles.map((f) => ({ ...f, type: 'JS' })),
  ].sort((a, b) => b.unusedBytes - a.unusedBytes);

  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<title>Coverage Report - ${escapeHtml(meta.url)}</title>
<style>
  * { box-sizing: border-box; }
  body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; margin: 0; padding: 24px; background: #f8fafc; color: #0f172a; }
  h1 { font-size: 20px; margin: 0 0 8px; }
  .meta { color: #475569; font-size: 13px; margin-bottom: 20px; }
  .cards { display: grid; grid-template-columns: repeat(auto-fit, minmax(210px, 1fr)); gap: 12px; margin-bottom: 20px; }
  .card { background: #fff; border: 1px solid #e2e8f0; border-radius: 10px; padding: 14px 16px; }
  .card .k { font-size: 12px; color: #64748b; }
  .card .v { font-size: 22px; font-weight: 700; margin-top: 4px; }
  .card .s { font-size: 12px; color: #64748b; margin-top: 2px; }
  .toolbar { display: flex; gap: 10px; align-items: center; margin-bottom: 12px; flex-wrap: wrap; }
  input[type="search"] { padding: 7px 12px; border: 1px solid #cbd5e1; border-radius: 6px; width: 320px; font-size: 13px; }
  .btn { padding: 6px 12px; border: 1px solid #cbd5e1; background: #fff; border-radius: 6px; cursor: pointer; font-size: 13px; }
  .btn.active { background: #0f172a; color: #fff; border-color: #0f172a; }
  table { width: 100%; border-collapse: collapse; background: #fff; border: 1px solid #e2e8f0; border-radius: 10px; overflow: hidden; font-size: 13px; }
  th, td { padding: 9px 12px; border-bottom: 1px solid #f1f5f9; text-align: left; }
  th { background: #f1f5f9; font-weight: 600; color: #334155; }
  td.num, th.num { text-align: right; font-variant-numeric: tabular-nums; }
  .badge { display: inline-block; padding: 2px 7px; border-radius: 999px; font-size: 11px; font-weight: 600; }
  .badge.CSS { background: #dbeafe; color: #1d4ed8; }
  .badge.JS { background: #fef3c7; color: #b45309; }
  .bar { width: 140px; height: 10px; background: #ef4444; border-radius: 5px; overflow: hidden; display: inline-block; vertical-align: middle; }
  .bar > span { display: block; height: 100%; background: #10b981; }
  .url { word-break: break-all; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 12px; }
</style>
</head>
<body>
  <h1>页面 HTML &amp; CSS/JS 覆盖率报告</h1>
  <div class="meta">URL: <a href="${escapeHtml(meta.url)}" target="_blank">${escapeHtml(meta.url)}</a> ｜ 视口: ${escapeHtml(meta.viewport)} ｜ 时间: ${escapeHtml(meta.timestamp)}</div>
  <div class="cards">
    <div class="card"><div class="k">原始 HTML / 渲染 HTML</div><div class="v">${fmtBytes(htmlStats.rawBytes)}</div><div class="s">DOM: ${fmtBytes(htmlStats.renderedBytes)} ｜ H1 偏移: ${htmlStats.h1OffsetBytes >= 0 ? fmtBytes(htmlStats.h1OffsetBytes) : 'N/A'}</div></div>
    <div class="card"><div class="k">CSS 覆盖率 (${summary.css.count} 个)</div><div class="v">${pct(summary.css.usedBytes, summary.css.totalBytes)}</div><div class="s">总计 ${fmtBytes(summary.css.totalBytes)} ｜ 未用 ${fmtBytes(summary.css.unusedBytes)}</div></div>
    <div class="card"><div class="k">JS 覆盖率 (${summary.js.count} 个)</div><div class="v">${pct(summary.js.usedBytes, summary.js.totalBytes)}</div><div class="s">总计 ${fmtBytes(summary.js.totalBytes)} ｜ 未用 ${fmtBytes(summary.js.unusedBytes)}</div></div>
    <div class="card"><div class="k">零使用率 CSS 文件</div><div class="v">${cssFiles.filter(f => f.usedBytes === 0 && f.totalBytes > 0).length}</div><div class="s">共 ${fmtBytes(cssFiles.filter(f => f.usedBytes === 0).reduce((a, b) => a + b.totalBytes, 0))} 可评估移除</div></div>
  </div>
  <div class="toolbar">
    <input id="q" type="search" placeholder="过滤文件名 / URL...">
    <button class="btn active" data-filter="ALL">全部 (${rows.length})</button>
    <button class="btn" data-filter="CSS">仅 CSS (${cssFiles.length})</button>
    <button class="btn" data-filter="JS">仅 JS (${jsFiles.length})</button>
    <button class="btn" data-filter="ZERO_CSS">零使用率 CSS</button>
  </div>
  <table>
    <thead><tr><th>类型</th><th>来源</th><th class="num">总大小</th><th class="num">已用</th><th class="num">未用</th><th class="num">使用率</th><th>可视化 (绿=已用 / 红=未用)</th></tr></thead>
    <tbody id="tb"></tbody>
  </table>
<script>
const ROWS = ${JSON.stringify(rows)};
let curFilter = 'ALL';
const tb = document.getElementById('tb');
const q = document.getElementById('q');
function fmt(b){ return b>=1048576?(b/1048576).toFixed(2)+' MB':b>=1024?(b/1024).toFixed(1)+' KB':b+' B'; }
function render(){
  const kw = q.value.trim().toLowerCase();
  const list = ROWS.filter(r => {
    if (curFilter === 'CSS' && r.type !== 'CSS') return false;
    if (curFilter === 'JS' && r.type !== 'JS') return false;
    if (curFilter === 'ZERO_CSS' && !(r.type === 'CSS' && r.usedBytes === 0 && r.totalBytes > 0)) return false;
    if (kw && !r.label.toLowerCase().includes(kw)) return false;
    return true;
  });
  tb.innerHTML = list.map(r => {
    const p = r.totalBytes ? (r.usedBytes / r.totalBytes * 100) : 0;
    return '<tr>'
      + '<td><span class="badge '+r.type+'">'+r.type+'</span></td>'
      + '<td class="url">'+r.label.replace(/&/g,'&amp;').replace(/</g,'&lt;')+'</td>'
      + '<td class="num">'+fmt(r.totalBytes)+'</td>'
      + '<td class="num">'+fmt(r.usedBytes)+'</td>'
      + '<td class="num">'+fmt(r.unusedBytes)+'</td>'
      + '<td class="num">'+p.toFixed(1)+'%</td>'
      + '<td><span class="bar"><span style="width:'+p.toFixed(1)+'%"></span></span></td>'
      + '</tr>';
  }).join('');
}
document.querySelectorAll('.btn').forEach(b => b.addEventListener('click', () => {
  document.querySelectorAll('.btn').forEach(x => x.classList.remove('active'));
  b.classList.add('active');
  curFilter = b.dataset.filter;
  render();
}));
q.addEventListener('input', render);
render();
</script>
</body>
</html>`;
}

async function main() {
  const opts = parseArgs(process.argv);
  fs.mkdirSync(opts.out, { recursive: true });

  // 1. Fetch raw server response HTML directly
  let rawHtml = '';
  try {
    const resp = await fetch(opts.url, { redirect: 'follow' });
    rawHtml = await resp.text();
  } catch (err) {
    console.warn(`Warning: direct fetch failed (${err.message}); will fallback to rendered HTML.`);
  }

  const chromePath = findChrome();
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'url-cov-chrome-'));
  let chromeProc = null;
  let cdp = null;

  try {
    const launched = await launchChrome(chromePath, userDataDir, opts.width, opts.height);
    chromeProc = launched.proc;

    // Get first page target wsUrl
    const targetsResp = await fetch(`http://127.0.0.1:${launched.port}/json/list`);
    const targets = await targetsResp.json();
    const pageTarget = targets.find((t) => t.type === 'page') || targets[0];
    if (!pageTarget?.webSocketDebuggerUrl) throw new Error('No page target found in Chrome');

    cdp = new CDPClient(pageTarget.webSocketDebuggerUrl);
    await cdp.connect();

    await cdp.send('Page.enable');
    await cdp.send('DOM.enable');
    await cdp.send('CSS.enable');
    await cdp.send('Runtime.enable');
    await cdp.send('Profiler.enable');
    await cdp.send('Emulation.setDeviceMetricsOverride', {
      width: opts.width,
      height: opts.height,
      deviceScaleFactor: 1,
      mobile: opts.width <= 480,
    });

    const styleSheets = new Map();
    cdp.on('CSS.styleSheetAdded', ({ header }) => {
      styleSheets.set(header.styleSheetId, header);
    });

    const scripts = new Map();
    await cdp.send('Debugger.enable');
    cdp.on('Debugger.scriptParsed', (params) => {
      scripts.set(params.scriptId, params);
    });

    await cdp.send('CSS.startRuleUsageTracking');
    await cdp.send('Profiler.startPreciseCoverage', { callCount: false, detailed: true });

    const loadPromise = cdp.waitFor('Page.loadEventFired', opts.timeout);
    await cdp.send('Page.navigate', { url: opts.url });
    await loadPromise;

    if (opts.scroll) {
      await cdp.send('Runtime.evaluate', {
        expression: `(async () => {
          const h = document.body ? document.body.scrollHeight : 0;
          for (let y = 0; y <= h; y += Math.max(400, window.innerHeight)) {
            window.scrollTo(0, y);
            await new Promise(r => setTimeout(r, 120));
          }
          window.scrollTo(0, 0);
        })()`,
        awaitPromise: true,
      });
    }

    if (opts.wait > 0) {
      await new Promise((r) => setTimeout(r, opts.wait));
    }

    // Grab rendered DOM HTML
    const domRes = await cdp.send('Runtime.evaluate', {
      expression: 'document.documentElement ? "<!DOCTYPE html>\\n" + document.documentElement.outerHTML : ""',
      returnByValue: true,
    });
    const renderedHtml = domRes.result?.value || '';
    if (!rawHtml) rawHtml = renderedHtml;

    // Stop CSS coverage
    const { ruleUsage } = await cdp.send('CSS.stopRuleUsageTracking');
    const cssUsageById = new Map();
    for (const u of ruleUsage) {
      if (!u.used) continue;
      if (!cssUsageById.has(u.styleSheetId)) cssUsageById.set(u.styleSheetId, []);
      cssUsageById.get(u.styleSheetId).push({ start: u.startOffset, end: u.endOffset });
    }

    const cssFiles = [];
    const expandedCssParts = [];
    const usedCssParts = [];
    let inlineStyleIdx = 0;

    for (const [id, header] of styleSheets.entries()) {
      let text = '';
      try {
        const res = await cdp.send('CSS.getStyleSheetText', { styleSheetId: id });
        text = res.text || '';
      } catch {
        continue;
      }
      const totalBytes = Buffer.byteLength(text, 'utf8');
      if (totalBytes === 0 && !header.sourceURL) continue;

      const label = header.sourceURL
        ? header.sourceURL
        : `inline <style> #${++inlineStyleIdx} (line ${(header.startLine || 0) + 1})`;
      const ranges = mergeRanges(cssUsageById.get(id) || []);
      let usedText = '';
      for (const r of ranges) {
        usedText += text.slice(r.start, r.end) + '\n';
      }
      const usedBytes = ranges.reduce((sum, r) => sum + Buffer.byteLength(text.slice(r.start, r.end), 'utf8'), 0);
      const unusedBytes = Math.max(0, totalBytes - usedBytes);

      cssFiles.push({ label, sourceURL: header.sourceURL || '', isInline: !header.sourceURL, totalBytes, usedBytes, unusedBytes });
      expandedCssParts.push(`/* ===== ${label} (${fmtBytes(totalBytes)}, used ${pct(usedBytes, totalBytes)}) ===== */\n${text}\n`);
      if (usedText.trim()) {
        usedCssParts.push(`/* ===== USED FROM: ${label} (${fmtBytes(usedBytes)} / ${fmtBytes(totalBytes)}) ===== */\n${usedText}`);
      }
    }
    cssFiles.sort((a, b) => b.unusedBytes - a.unusedBytes);

    // Stop JS coverage
    const { result: jsCovResult } = await cdp.send('Profiler.takePreciseCoverage');
    await cdp.send('Profiler.stopPreciseCoverage');

    const jsFiles = [];
    let inlineScriptIdx = 0;
    for (const entry of jsCovResult) {
      const meta = scripts.get(entry.scriptId);
      let source = '';
      try {
        const res = await cdp.send('Debugger.getScriptSource', { scriptId: entry.scriptId });
        source = res.scriptSource || '';
      } catch {
        continue;
      }
      const totalBytes = Buffer.byteLength(source, 'utf8');
      if (totalBytes === 0) continue;

      // V8 precise coverage ranges are nested: outer ranges (e.g. top-level script)
      // have count > 0 while unexecuted inner functions have count === 0.
      // Paint a byte/char bitmap in outer-to-inner order so inner count===0 overrides outer count>0.
      const flatRanges = [];
      for (const fn of entry.functions || []) {
        for (const r of fn.ranges || []) {
          if (r.endOffset > r.startOffset) flatRanges.push(r);
        }
      }
      flatRanges.sort((a, b) => a.startOffset - b.startOffset || b.endOffset - a.endOffset);
      const len = source.length;
      const usedMask = new Uint8Array(len);
      for (const r of flatRanges) {
        const s = Math.max(0, Math.min(len, r.startOffset));
        const e = Math.max(0, Math.min(len, r.endOffset));
        usedMask.fill(r.count > 0 ? 1 : 0, s, e);
      }
      let usedChars = 0;
      for (let i = 0; i < len; i++) {
        if (usedMask[i]) usedChars++;
      }
      const usedBytes = len > 0 ? Math.round((usedChars / len) * totalBytes) : 0;
      const unusedBytes = Math.max(0, totalBytes - usedBytes);
      const url = entry.url || meta?.url || '';
      const label = url ? url : `inline <script> #${++inlineScriptIdx}`;
      jsFiles.push({ label, url, isInline: !url, totalBytes, usedBytes, unusedBytes });
    }
    jsFiles.sort((a, b) => b.unusedBytes - a.unusedBytes);

    const h1Match = rawHtml.match(/<h1[\s>]/i);
    const h1OffsetBytes = h1Match ? Buffer.byteLength(rawHtml.slice(0, h1Match.index), 'utf8') : -1;

    const data = {
      meta: {
        url: opts.url,
        viewport: `${opts.width}x${opts.height}`,
        timestamp: new Date().toISOString(),
        outDir: opts.out,
      },
      htmlStats: {
        rawBytes: Buffer.byteLength(rawHtml, 'utf8'),
        renderedBytes: Buffer.byteLength(renderedHtml, 'utf8'),
        h1OffsetBytes,
      },
      summary: {
        css: {
          count: cssFiles.length,
          totalBytes: cssFiles.reduce((a, b) => a + b.totalBytes, 0),
          usedBytes: cssFiles.reduce((a, b) => a + b.usedBytes, 0),
          unusedBytes: cssFiles.reduce((a, b) => a + b.unusedBytes, 0),
        },
        js: {
          count: jsFiles.length,
          totalBytes: jsFiles.reduce((a, b) => a + b.totalBytes, 0),
          usedBytes: jsFiles.reduce((a, b) => a + b.usedBytes, 0),
          unusedBytes: jsFiles.reduce((a, b) => a + b.unusedBytes, 0),
        },
      },
      cssFiles,
      jsFiles,
    };

    fs.writeFileSync(path.join(opts.out, 'page_raw.html'), rawHtml, 'utf8');
    fs.writeFileSync(path.join(opts.out, 'page_rendered.html'), renderedHtml, 'utf8');
    fs.writeFileSync(path.join(opts.out, 'expanded_all.css'), expandedCssParts.join('\n'), 'utf8');
    fs.writeFileSync(path.join(opts.out, 'used_only.css'), usedCssParts.join('\n'), 'utf8');
    fs.writeFileSync(path.join(opts.out, 'coverage_data.json'), JSON.stringify(data, null, 2), 'utf8');
    fs.writeFileSync(path.join(opts.out, 'coverage_report.md'), buildMarkdownReport(data), 'utf8');
    fs.writeFileSync(path.join(opts.out, 'coverage_report.html'), buildHtmlReport(data), 'utf8');

    console.log(JSON.stringify({
      ok: true,
      outDir: opts.out,
      htmlStats: data.htmlStats,
      summary: data.summary,
      zeroUseCssCount: cssFiles.filter((f) => f.usedBytes === 0 && f.totalBytes > 0).length,
    }, null, 2));
  } finally {
    if (cdp) cdp.close();
    if (chromeProc) {
      try { chromeProc.kill('SIGTERM'); } catch {}
    }
    try { fs.rmSync(userDataDir, { recursive: true, force: true }); } catch {}
  }
}

main().catch((err) => {
  console.error('Analysis failed:', err.stack || err.message);
  process.exit(1);
});
