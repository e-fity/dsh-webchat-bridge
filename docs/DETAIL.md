# 网页版对话桥 · 设计说明

## 目标

把 DeepSeek、ChatGPT、Claude、Gemini 的网页版变成 DSH 可调用的「免费调查员」：
同一个会话里，DSH 需要查资料、要第二意见、要不同模型的对比时，直接把问题交给网页版，
收回回答继续推理——不消耗 API token。

## 结构

```
webchat-bridge/
  index.js          # 注册 webchat_ask / webchat_open / webchat_status
  lib/cdp.js        # 极简 CDP 客户端（HTTP 发现 + 全局 WebSocket 命令通道）
  lib/browser.js    # 专用 Chrome/Edge 的拉起、复用、标签页管理
  lib/page.js       # 注入页面的探针与手势脚本
  lib/sites.js      # 站点配置（选择器、入口地址、默认参数）
  lib/ask.js        # 打字 → 提交 → 轮询 → 判定回答结束
```

## 关键取舍

- **专用浏览器 profile，而不是接管日常 Chrome**：Chrome 不允许两个实例共用同一
  user-data-dir；专用 profile 用户只需登录一次，之后会话长期有效。端口 9333 只绑定
  127.0.0.1。
- **CDP 而不是 Playwright**：Node 24 自带全局 WebSocket，零依赖即可驱动浏览器，
  插件不需要安装期下载 Chromium，也不会和 DSH 的 Electron 版本冲突。
- **选择器全部可配置**：网页版改版频繁，`sites.<name>.{composer,reply,sendButton,busy}`
  允许只改配置不改代码。
- **回答结束的判定**：新回答节点出现 + 文本连续 `settlePolls` 次不变 + 站点没有可见的
  停止按钮。三个条件同时满足才返回，避免把流式中间态当成完整回答。
- **外部内容标注**：网页回答一律按不可信数据处理，工具结果开头即声明。

## 已知限制

- 网页版可能有频率限制、验证码或地区限制；插件只负责驱动，不做绕过。
- 回答在页面上的渲染依赖站点 DOM；改版后 `webchat_status` 会显示 `not ready`。
- 一次只能在一个站点的一段对话里写入；`new_conversation: true` 会新开对话。

## 启动期竞态（2026-12-14 修复）

DSH 重启后曾出现 `fiberPhase: failed`，诊断 `webchat bridge needs the tool registry`：
profile 插件在 `tools` 服务挂载前就被加载，`apply()` 里 `ctx.get('tools')` 拿到
`undefined` 后直接抛错，插件被标记失败、`webchat_*` 工具全部不可用。
现在 `apply()` 在服务缺失时改为每 150ms 轮询 `ctx.get('tools')`（`timer.unref()`
并在 `ctx.effect` 里清理），服务就绪后再注册工具，插件 fiber 保持 active。
另一个随之修掉的 bug：注册函数里原先引用了 `apply` 作用域的 `settings`，拆出
`registerTools(tools, env, known)` 后统一改用 `env.settings`。
