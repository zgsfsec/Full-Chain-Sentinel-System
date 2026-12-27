# 控制台截图来源

[中文首页](../../README.md) · [English README](../../README.en.md)

本目录存放当前控制台的截图，供首页与使用、部署、移动端指南共用。

## 2.4.0 模拟数据截图（2026-12-27）

- 截图日期：2026-12-27（Asia/Shanghai），控制台版本 **2.4.0**；源码基准为 `ae8850c8c7c8a7106d858046dea07d21e0da0e79`。
- 使用源码启动的完整控制台：`node packages/web/src/index.ts --host 127.0.0.1 --port 17999 --no-gate --no-consent --no-tls`，配置目录、项目目录与工作目录通过 `SENTINEL_CODING_AGENT_DIR`、`SENTINEL_PROJECTS_DIR` 指向独立临时目录，演示账号通过应用自带的初始化逻辑预置后实际登录截图。没有拼装局部组件、修改 DOM 或拦截并伪造 API。
- 截图由 Playwright 驱动的无头 Chromium 浏览器访问上述完整控制台截取，中文界面。视口为 1600 × 1000；`code-intel-create.png` 为 1600 × 1400，`report-template-editor.jpg` 为 1600 × 1200。`report-templates.jpg`、`report-template-editor.jpg`、`chat-report-template.jpg` 直接保存为 JPEG，其余为 PNG。
- **页面数据均为预置的模拟演示数据**：两个虚构项目「示例商城外部渗透」「示例能源内网评估」，以及对应的演示会话与工作目录文件、漏洞、资产、审批流水、监督记录、业务建模、开源情报监控、报告模板、安卓/iOS 设备、MITM 与 WebFuzz 记录、模型库、代理、通知组、MCP 服务器、POC 模板与订阅等。域名使用 `.example` 示例域，IP 使用文档示例网段，密钥、令牌、账号与 webhook 均为演示占位值，不含真实凭据；未调用真实模型或外网 API，页面中的在线设备、请求响应、同步结果与统计数字均为模拟数据展示，不代表真实测试结果。
- 部分画面通过页面交互展示状态：对话选中「商城订单与支付接口评估」；WebFuzz 从发送历史恢复订单查询请求与 200 响应；新建工程向导填写示例工程名称与目标清单但未提交；开源情报打开「新增监控」并填写示例仓库地址但未提交；文件面板进入 `evidence/` 并打开 `summary.md`；报告模板编辑打开自定义模板「Web 安全测试报告（示例商城）」；`chat-report-template.jpg` 打开对话中的报告类型与模板设置浮层。
- 截图后清理本次独立服务、临时数据与演示容器。原有控制台、项目与用户数据未用于截图。

## 未更新的文档引用截图

`setup.png`、`consent.png`、`project-create.png`、`plugins.png`、`plugin-development.png` 仅由部署与使用指南引用，不在本次重截范围内，保留此前记录：

- `setup.png` 展示浅色登录与初始化布局，源码基准为 `af211ff97496973c66aa0032105b2fe62edf17ec`（2026-11-06）。
- `consent.png`、`project-create.png`、`plugins.png`、`plugin-development.png` 来自 2.3.0 基础截图（2026-11-06，源码基准 `c5a9b37c87eac3576e73c82b78a9cd4fe803536d`）。

各图片的尺寸、SHA-256 与版本信息记录在 [manifest.json](manifest.json) 对应条目中；`mockData: true` 表示 2.4.0 这组截图使用了模拟数据。

## 图片索引

| 文件 | 控制台入口 | 尺寸 |
| --- | --- | --- |
| [android.png](android.png) | 资产与工具 → 安卓设备 | 1600 × 1000 |
| [api-modeling.png](api-modeling.png) | 资产与工具 → 业务建模 | 1600 × 1000 |
| [approvals.png](approvals.png) | 执行与审计 → 审批 | 1600 × 1000 |
| [asset-discovery.png](asset-discovery.png) | 设置 → 资产测绘 | 1600 × 1000 |
| [assets.png](assets.png) | 资产与工具 → 资产库 | 1600 × 1000 |
| [chat.png](chat.png) | 工作台 → 对话 | 1600 × 1000 |
| [chat-report-template.jpg](chat-report-template.jpg) | 工作台 → 对话 → 报告类型与模板设置 | 1600 × 1000 |
| [code-intel-create.png](code-intel-create.png) | 情报 → 开源情报 → 新增监控 | 1600 × 1400 |
| [code-intel.png](code-intel.png) | 情报 → 开源情报 | 1600 × 1000 |
| [consent.png](consent.png) | 首次访问 → 授权与风险承诺 | 1600 × 1000 |
| [dashboard.png](dashboard.png) | 工作台 → 项目概览 | 1600 × 1000 |
| [engagement-create.png](engagement-create.png) | 工作台 → 工程 → 新建工程 | 1600 × 1000 |
| [environment.png](environment.png) | 设置 → 环境 | 1600 × 1000 |
| [files.png](files.png) | 工作台 → 对话 → 更多 → 文件 | 1600 × 1000 |
| [ios.png](ios.png) | 资产与工具 → iOS 设备 | 1600 × 1000 |
| [mcp.png](mcp.png) | 设置 → MCP | 1600 × 1000 |
| [mitm.png](mitm.png) | 资产与工具 → MITM 中心 | 1600 × 1000 |
| [model-roles.png](model-roles.png) | 设置 → 模型 → 角色分配 | 1600 × 1000 |
| [models.png](models.png) | 设置 → 模型 → 模型库 | 1600 × 1000 |
| [notifications.png](notifications.png) | 设置 → 通知 | 1600 × 1000 |
| [official-plugins.png](official-plugins.png) | 设置 → 插件 → 官方插件 | 1600 × 1000 |
| [permissions.png](permissions.png) | 设置 → 权限 | 1600 × 1000 |
| [plugin-development.png](plugin-development.png) | 设置 → 插件 → 开发文档 | 1600 × 1000 |
| [plugins.png](plugins.png) | 设置 → 插件 → 已安装 | 1600 × 1000 |
| [poc-feeds.png](poc-feeds.png) | 设置 → POC 订阅 | 1600 × 1000 |
| [pocs.png](pocs.png) | 资产与工具 → POC 库 | 1600 × 1000 |
| [presets.png](presets.png) | 设置 → 预设 Agent | 1600 × 1000 |
| [project-create.png](project-create.png) | 项目 → 新建项目 | 1600 × 1000 |
| [projects.png](projects.png) | 工作台 → 项目 | 1600 × 1000 |
| [proxies.png](proxies.png) | 系统 → 代理 | 1600 × 1000 |
| [report-templates.jpg](report-templates.jpg) | 资产与工具 → 报告中心 → Markdown 模板 | 1600 × 1000 |
| [report-template-editor.jpg](report-template-editor.jpg) | 资产与工具 → 报告中心 → Markdown 模板 → 编辑 | 1600 × 1200 |
| [setup.png](setup.png) | 首次访问 → 创建管理员账号 | 1600 × 1000 |
| [supervision.png](supervision.png) | 执行与审计 → 监督 | 1600 × 1000 |
| [vulnerabilities.png](vulnerabilities.png) | 资产与工具 → 漏洞 | 1600 × 1000 |
| [web-search.png](web-search.png) | 设置 → Web 搜索 | 1600 × 1000 |
| [webfuzz.png](webfuzz.png) | 资产与工具 → WebFuzz | 1600 × 1000 |

## 后续更新

1. 使用当前源码启动完整控制台，配置独立数据目录；保留真实登录、授权、项目与 Docker 路径。
2. 从对应导航进入页面，等待后端加载完成和字体就绪再截图；表单通过页面按钮打开。
3. 若截图使用模拟数据，必须在本文档说明模拟范围，并确保不含真实凭据、真实客户数据或真实外网结果；若展示真实请求或设备，不得伪造响应或连接状态。
4. 直接覆盖对应的可读文件名，同时更新本页版本、日期、尺寸及 [manifest.json](manifest.json) 中的 SHA-256。
5. 检查中英文 README 和相关指南的所有图片能够加载，并检查功能介绍与当前页面一致。
