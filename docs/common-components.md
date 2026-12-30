# 通用组件与公共工具

> 新增 UI 或工具函数前先查这里，避免重复造轮子。历史全量清单（原 architecture-ui.md）已随归档删除。新增**可复用**组件/工具时同步更新本文；功能专用的留在各自 `features/` 里，不要塞进这里。

> 新增/删除可复用组件时在同一个提交里更新本文——文档里的路径由根目录 `docs-drift.test.ts` 校验，对不上就红。

## 1. 基础 UI 原语（`web/src/components/`）

| 组件                               | 用途                          |
| ---------------------------------- | ----------------------------- |
| `Dialog.tsx` · `Modal.tsx`         | 弹窗基础件（遮罩、层级、Esc） |
| `Dropdown.tsx` · `ContextMenu.tsx` | 下拉与右键菜单                |
| `HintTip.tsx` · `HoverDetail.tsx`  | 提示与悬浮详情                |
| `HalfRingSpinner.tsx`              | 加载指示                      |
| `SlotErrorBoundary.tsx`            | 插件/插槽隔离错误边界         |
| `DeferredMount.tsx`                | 延迟挂载                      |
| `NotificationPopover.tsx`          | 通知弹层                      |

## 2. 消息与 Markdown 渲染

| 组件                                         | 用途                                                   |
| -------------------------------------------- | ------------------------------------------------------ |
| `Markdown.tsx` · `StreamMarkdown.tsx`        | Markdown / 流式 Markdown（图片走 `image-aspect` 占位） |
| `MermaidBlock.tsx` · `mermaid.ts`            | mermaid 图表（单源 `web/src/mermaid-render.ts`）       |
| `Message.tsx`                                | 单条消息（memo 化）                                    |
| `MessageList.tsx`                            | 消息列表 + 虚拟窗口入口                                |
| `LazyMount.tsx`                              | 窗口内条目的挂载/卸载/测高                             |
| `ThinkingBlock.tsx` · `CollapsedMessage.tsx` | 思考块 / 折叠消息                                      |
| `ToolCallBlock.tsx` · `InlineToolCard.tsx`   | 工具调用卡片                                           |

虚拟窗口算法单源：`web/src/features/messages/list/use-lazy-window.ts`（几何不变量随归档删除，以该文件的注释与就近单测为准）。

## 3. 终端

| 组件                                                   | 用途                                      |
| ------------------------------------------------------ | ----------------------------------------- |
| `TerminalPanel.tsx`                                    | 终端 dock（标签、状态点、右键菜单）       |
| `TermXterm.tsx`                                        | xterm 实例（attach/resize/重连/输入排队） |
| `TerminalDockControls.tsx` · `TerminalContextMenu.tsx` | dock 控制与终端菜单                       |

客户端链路状态单源：`web/src/terminal-bridge.ts`（`terminalLinkState` / `subscribeTerminalLink`）。

## 4. 面板与布局壳

`TopBar.tsx` · `LeftPanel.tsx` · `RightPanel.tsx` · `BottomDock.tsx` · `SideDock.tsx` · `FooterBar.tsx` · `WorkspaceSwitchSkeleton.tsx`（工作区切换骨架屏）

用量与分析的浮层：`UsagePanel.tsx`（引擎用量曲线）· `AnalysisPanel.tsx`（对话分步时间线 / 工具耗时 / 指标时间线，逻辑单源 `web/src/conversation-analysis.ts`）。

## 5. 设置、搜索与文件

| 组件                                                             | 用途                         |
| ---------------------------------------------------------------- | ---------------------------- |
| `SettingsModal.tsx` · `LocaleModal.tsx` · `ThemeMarketModal.tsx` | 设置/语言/主题               |
| `GlobalSearchModal.tsx` · `SearchBar.tsx`                        | 全局搜索（Ctrl+K）与页内搜索 |
| `QuestionDialog.tsx` · `ToolApprovalDialog.tsx`                  | 提问 / 工具审批              |
| `FilePreview.tsx` · `ImageLightbox.tsx` · `DirectoryBrowser.tsx` | 文件预览、图片灯箱、目录浏览 |

## 6. 跨端公共工具（`shared/`）

`protocol.ts`（HTTP/WS 协议类型，server/web 共用）· `protocol-attachments.ts` · `protocol-background.ts` · `protocol-scheduler.ts` · `protocol-canvas.ts` · `protocol-contracts.ts`（引擎契约）· `engine-catalog.ts` · `model-error-types.ts` · `composer-draft.ts` · `payload-limits.ts`（details ≤64KB 常量）· `tool-surface.ts`（工具面枚举）· `version-compare.ts` · `data-dir.ts` · `chat-decorations.ts` · `env-compat.ts` · `hide-console-windows.ts` · `instance-lock.ts`

> `shared/` 是重构 Phase 1 的落点：协议类型与 web/server 共用的纯函数都应收上来，而不是继续留在 `server/`。

## 7. 前端跨功能纯模块（`web/src/` 根目录，节选）

`api-client.ts`（HTTP 单源）· `i18n/` · `conversation-order.ts`（侧栏排序）· `swipe-drawer.ts`（边缘滑动轴锁）· `workspace-swipe.ts`（工作区横滑判定）· `image-aspect.ts`（图片尺寸记忆）· `shortcut-stack.ts`（Esc 栈）· `terminal-tabs.ts`（终端标签排序）· `scroll-classify.ts` · `copy-text.ts` · `cost-format.ts` · `conversation-analysis.ts`（对话分析纯逻辑）· `turn-latency.ts`（首字延迟实测采样）

## 8. 规则

- 先搜后写：`web/src/components/` 与本文没有的，再考虑新建。
- 通用组件放 `components/` 并在本文登记；只服务一个功能的放对应 `features/`。
- 组件不许自己直连 HTTP/WS：走 `api-client.ts` 或 `app-globals`。
- 样式跟组件同域命名，颜色/间距用 CSS 变量，不写死。
- 写「真机」测试（真服务 / 真浏览器 / 真引擎席位）**不要自己造夹具**：用 [`project-outline.md` §5.1](./project-outline.md#51-真机测试组件servertestingreal-env) 里的 `server/testing/real-env/`。
