---
name: url-html-coverage
description: >-
  Given any webpage URL (localhost or public HTTP/HTTPS), use headless Chrome CDP to
  export the full raw and rendered HTML, expand all loaded CSS (plus a used-only CSS extract),
  and generate CSS/JS code coverage reports in Markdown, interactive HTML, and JSON.
  Use when the user provides a URL and asks to export full HTML, expand all CSS, audit unused
  CSS/JS, or generate a page coverage report (覆盖率报告、导出完整HTML、展开CSS、分析未用CSS/JS、页面瘦身诊断).
---

# URL HTML 导出与 CSS/JS 覆盖率分析 Skill

## 适用场景

当用户提供一个网址（本地 `http://localhost:...` 或线上 `https://...`），并要求：
- 输出完整的页面 HTML（原始服务端响应 + 渲染后 DOM）；
- 展开该页面引用的全部 CSS 代码；
- 生成 CSS / JS 代码覆盖率报告（定位零使用率或高冗余样式表/脚本，用于页面瘦身与 LCP/GEO 优化）。

## 核心能力与产物

内置零依赖脚本 `scripts/analyze_url.mjs`（基于 Node.js 22+ 原生 `WebSocket`/`fetch` + 本机无头 Chrome CDP 的 `CSS.startRuleUsageTracking` 与 `Profiler.startPreciseCoverage`，与 Chrome DevTools Coverage 引擎完全一致），单次运行输出 7 份产物：

1. `page_raw.html` — 服务端返回的原始响应 HTML
2. `page_rendered.html` — 浏览器执行 JS 渲染后的完整 DOM HTML
3. `expanded_all.css` — 按加载顺序展开的全部外链与内联 CSS 源码（含来源注释与使用率）
4. `used_only.css` — 仅包含当前页面实际命中规则的精简 CSS
5. `coverage_report.md` — Markdown 覆盖率报告（总览指标 + 零使用率 CSS + 明细排行）
6. `coverage_report.html` — 可视化交互报告（支持按类型/零使用率/关键字过滤，红绿进度条直观展示）
7. `coverage_data.json` — 完整结构化 JSON 数据

## 执行步骤

1. **确认目标网址与输出目录**
   - 必填参数：`<url>`（如 `http://localhost:8082/html/web/en/day-tour/1day-shenzhen-future-tech-tour.html`）。
   - 输出目录建议放到当前工作区的 `coverage_reports/<slug>`（可通过 `--out` 指定）。
   - 如需移动端覆盖率，可加 `--mobile`（视口 `390x844`），或自定义 `--viewport 1440x900`。

2. **运行抓取与覆盖率分析脚本**

```bash
node ~/.agents/skills/url-html-coverage/scripts/analyze_url.mjs "<URL>" \
  --out "<输出目录>"
```

可选参数：
- `--viewport 1440x900`：自定义视口尺寸（默认 `1440x900`）
- `--mobile`：切换为移动端视口（`390x844`）
- `--wait 2000`：页面 `load` 后额外等待毫秒数（默认 `2000`）
- `--no-scroll`：禁用自动滚动页面（默认开启滚动，用于触发懒加载区域与样式）
- `--timeout 45000`：页面加载超时毫秒数（默认 `45000`）

3. **向用户汇报结果**
   - 读取 `coverage_report.md` 中的核心数据，向用户简洁汇总：
     - 原始 HTML / 渲染后 HTML 体积、`<h1>` 字节偏移；
     - CSS 总数、总大小、已用/未用比例、**零使用率 CSS 数量与总体积**；
     - JS 总数、总大小、已用/未用比例；
     - Top 5 最大冗余 CSS/JS 文件。
   - 提供可点击的 `file://` 链接指向 `page_raw.html`、`page_rendered.html`、`expanded_all.css`、`used_only.css`、`coverage_report.md` 与 `coverage_report.html`。

## 注意事项

- 脚本会自动查找本机 Chrome/Chromium（macOS 默认 `/Applications/Google Chrome.app/Contents/MacOS/Google Chrome`）；如路径非默认，可设置环境变量 `CHROME_PATH`。
- 覆盖率反映的是**当前视口 + 初始加载与滚动状态**下实际命中的规则；交互态（如点击弹窗、Tab 切换、移动端断点）涉及的样式在删除前应结合桌面端与 `--mobile` 两次报告交叉确认。
- 严禁用于绕过登录鉴权或 CAPTCHA；若目标网址受反爬/验证码拦截，应停止并告知用户。
