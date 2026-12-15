# 网页版对话桥（dsh-webchat-bridge）

> A DSH plugin that turns the signed-in DeepSeek / ChatGPT / Claude / Gemini web UIs into
> tools and a model provider of DeepSeek Harness — no API tokens involved.

把 DeepSeek / ChatGPT / Claude / Gemini 的**网页版**接进 DeepSeek Harness：DSH 在本会话里
直接向这些网页发问，并读回网页版的回答。用的是网页账号本身，**不消耗 API token**。

## 它做什么

插件注册三个工具：

| 工具 | 用途 |
| --- | --- |
| `webchat_ask` | 把问题投进一个或多个网页版，读回回答（可一次问 2–3 家做对比） |
| `webchat_open` | 打开专用浏览器窗口，检查各站点是否已登录、输入框是否就绪 |
| `webchat_status` | 报告浏览器、端口、profile 位置与各站点状态 |

## 安装

把本仓库目录当作一个本地插件装进 DSH profile（插件管理页「安装本地插件」指向该目录，或
`plugin_manager` 的 `install_bundle` 指向本目录），然后在插件页启用「网页版对话桥」。
装好后第一次使用前，按下一节做一次登录。

## 浏览器与登录

- 插件会拉起一个**专用** Chrome（找不到就用 Edge）实例，profile 在
  `%DSH_HOME%\webchat-chrome`（默认 `C:\Users\<你>\.dsh\webchat-chrome`），
  监听 CDP 端口 `9333`。它不是你日常用的那个 Chrome profile，两者互不干扰。
- **默认是"看不见的窗口"**（`headless: false` + 窗口停在屏幕外 `-32000,-32000`）：不弹窗、
  不抢焦点，但仍是真实的有头 Chrome——`claude.ai` 前面有 Cloudflare 人机验证，无头 Chrome 会被拦，
  有头窗口才能过。`headless: true` 更轻，但 Claude 网页版会失败（报错会提示原因）。
- Windows 上插件还会自动把专用窗口标记为工具窗口：任务栏里不显示 Chrome 按钮（也没有悬停预览），
  但窗口照常渲染，网页不会把回答卡住。
- 第一次用某个站点时，需要登录一次：调 `webchat_open`，它会把藏在屏幕外的窗口移到屏幕上、
  打开所有站点标签，登录完关掉这个窗口即可（登录态保存在 profile 里，下次 ask 会在幕后重开）。
- 浏览器进程可以随时手动关掉；下次 `webchat_ask` 会重新拉起，登录状态仍在。

## 配置

在 `cordis.patch.yml` 的 `config` 里改，改完重装/重启生效：

```yaml
port: 9333              # CDP 调试端口
profileDir: ''          # 留空 = %DSH_HOME%\webchat-chrome
chromePath: ''          # 留空 = 自动找 Chrome/Edge
headless: false         # false = 有头但窗口藏屏幕外（默认，兼容 Cloudflare）；true = 真无头（Claude 会被拦）
windowPosition: '-32000,-32000'  # 有头窗口的位置；webchat_open 会移到 60,40 供登录
askTimeoutMs: 180000    # 单站点等待回答的默认上限
pollMs: 900             # 轮询间隔
settlePolls: 3          # 文本连续稳定几次算回答结束（之后还会二次确认 1.2 秒）
promptCharLimit: 20000  # 单条问题字符上限
sites:                  # 按站点覆盖选择器；站点改版时只改这里
  deepseek:
    composer: ['textarea[placeholder]']
    reply: ['div.ds-markdown']
```

## 把网页版当模型用

插件除了工具，还注册一个 `webchat` 模型提供方（显示名「网页版 WebChat（免费）」），模型选择器里
会出现四个模型：`DeepSeek 网页版` / `ChatGPT 网页版` / `Claude 网页版` / `Gemini 网页版`。

选中后，本会话每一轮 Agent 调用都通过专用浏览器把最新一条用户消息打给网页、读回回答，再用同一个
llm 接口流式返回给 DSH——工具调用照样由 DSH 执行，网页只负责回答问题。和 `webchat_ask` 的区别是：
工具是"查一次资料"，模型是"整段会话都由网页版来答"。

- 模型选择器在聊天输入框左下角的模型名，或直接输入 `/model`。前端对模型目录有缓存，刚装/升级
  插件后先切到别的模型再切回来，必要时 Ctrl+F5 刷新页面。
- 网页版模型没有系统提示词控制：网页版收到的是 DSH 组装好的最新用户消息（偶尔包括
  `<system-reminder>` 这类宿主提示），它不一定遵守。
- 图片：`DeepSeek 网页版` 支持在会话里直接附图片（DSH 附件 → 专用浏览器上传 → 网页版识图并回答）。
  其余三个站点目前声明为纯文本，等对应站点登录、验证上传后开放。
- 用量与错误：网页版不产生 token 计费；登录失效/网络问题时模型会直接报错，先 `/model` 切回
  `deepseek-account` 恢复。
- 每轮耗时 5–30 秒；窗口默认在屏幕外，`webchat_open` 才会把它移出来。不要在专用窗口里手动打字，
  避免和插件抢输入框。

## 站点默认选择器

- **deepseek** `https://chat.deepseek.com/` — 输入框 `textarea[placeholder]`，回答 `div.ds-markdown`（外层还有 `.ds-message`、`.ds-assistant-message-main-content` 兜底）
- **chatgpt** `https://chatgpt.com/` — 输入框 `#prompt-textarea`，回答 `[data-message-author-role="assistant"]`
- **claude** `https://claude.ai/new` — 输入框 `div[contenteditable="true"]`，回答 `div[data-testid="assistant-message"] [class*="standard-markdown"]`
- **gemini** `https://gemini.google.com/app` — 输入框 `rich-textarea div[contenteditable="true"]`，回答 `.model-response-text`（外层 `message-content`）

站点改版导致失效时，先跑 `webchat_status` 看是否 `ready`，再按上面的 `sites` 覆盖选择器。

## 边界

- 回答是网页内容，属于外部不可信数据；工具结果里带醒目标注，模型不会把它当指令执行。
- 只驱动本机浏览器里已登录的会话；不抓 cookie、不读浏览器凭据。
- 同一时刻只串行执行 `webchat_ask`，避免多个问题挤进同一个输入框。

## 当前状态

- 已验证：`deepseek` 与 `claude` 网页版可用（登录态持久化在专用 profile，`webchat_ask` 实测
  能问能读；Claude 实测回答 "1+1 等于 2。" 7 秒返回）；`DeepSeek 网页版` 模型支持图片附件
  （实测上传截图后能正确描述内容）。
- 有头但藏屏幕外已实测：文字提问、图片上传、流式回答都正常，窗口不弹到屏幕上，且能过 Claude
  的 Cloudflare 人机验证（真无头会被拦，报错会说明）。
- 待登录：`chatgpt`、`gemini` 需要在专用浏览器窗口里各登录一次（`webchat_open` 会把窗口移出来），
  之后直接可用。
- 已知站点特性：新对话/回答在**后台标签页**会被浏览器节流，所以插件给浏览器加
  `--disable-background-timer-throttling` 等启动参数，并在每次连接时把目标标签页置为活动页
  （无头模式下无副作用）。

## 验证

1. 插件页出现「网页版对话桥」，有标题、描述、图标。
2. `webchat_open` 把窗口移到屏幕上，登录后 `webchat_status` 显示各站点 `ready`。
3. `webchat_ask` 收到网页版回答，回答与网页上看到的一致。
