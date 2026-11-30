# url-html-coverage

一个零依赖的 Agent Skill 与 CLI 工具：输入任意网页 URL（本地 `localhost` 或线上 `HTTP/HTTPS`），通过本机无头 Chrome CDP（与 Chrome DevTools Coverage 同源引擎）自动导出完整页面 HTML、展开全部加载的 CSS，并生成 CSS / JS 代码覆盖率报告。

## 产物清单

单次运行输出 7 份文件：

| 文件 | 说明 |
| --- | --- |
| `page_raw.html` | 服务端返回的原始响应 HTML |
| `page_rendered.html` | 浏览器执行 JS 渲染后的完整 DOM HTML |
| `expanded_all.css` | 按加载顺序展开的全部外链与内联 CSS 源码（带来源头注释与使用率） |
| `used_only.css` | 仅包含当前页面实际命中规则的精简 CSS |
| `coverage_report.md` | Markdown 覆盖率报告（总览、零使用率 CSS、文件明细排行） |
| `coverage_report.html` | 可视化交互覆盖率报告（支持按类型/零使用率/关键字过滤与红绿进度条） |
| `coverage_data.json` | 完整结构化 JSON 数据 |

## 环境要求

- **Node.js 22+**（使用内置 `WebSocket` 与 `fetch`，**零 npm 依赖**）
- 本机已安装 **Google Chrome / Chromium / Edge**（非默认路径可通过环境变量 `CHROME_PATH` 指定）

## 安装为 Agent Skill

```bash
git clone https://github.com/Dbyebye/url-html-coverage.git ~/.agents/skills/url-html-coverage
```

安装后，在支持的 Agent 中直接发送网址并说「导出完整 HTML 和覆盖率报告」或「分析未用 CSS/JS」即可触发。

## 命令行直接使用

```bash
# 桌面端 (默认 1440x900)
node scripts/analyze_url.mjs "https://example.com" --out ./coverage_out

# 移动端视口 (390x844)
node scripts/analyze_url.mjs "https://example.com" --mobile --out ./coverage_out_mobile
```

### 可选参数

- `--out <dir>`：指定输出目录（默认 `./coverage_reports/<slug>_<timestamp>`）
- `--viewport <WxH>`：自定义视口尺寸（默认 `1440x900`）
- `--mobile`：使用移动端视口 `390x844`
- `--wait <ms>`：页面 `load` 后额外等待毫秒数（默认 `2000`）
- `--no-scroll`：禁用自动滚动页面
- `--timeout <ms>`：页面加载超时毫秒数（默认 `45000`）
