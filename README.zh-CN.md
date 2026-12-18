[English](README.md) | 中文

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/images/raytrace-dark.svg">
    <img src="docs/images/raytrace-light.svg" alt="RayTrace" width="290">
  </picture>
</p>

<p align="center">
  <strong>在沙箱中运行编程智能体，用实际执行记录核对它的回答。</strong>
</p>

<p align="center">
  <a href="https://app.raytracer.si/demo">在线体验</a> ·
  <a href="https://docs.raytracer.si/">文档</a> ·
  <a href="https://www.raytracer.si/">官网</a> ·
  <a href="https://discord.gg/k7VWV5Gac9">Discord</a> ·
  <a href="CONTRIBUTING.md">参与贡献</a>
</p>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/images/eye-dark.svg">
    <img src="docs/images/eye-light.svg" alt="智能体报告读取了一次 ~/.bashrc，内核还记录了两次写入。" width="560">
  </picture>
</p>

## 为什么用 RayTrace？

智能体说“测试全部通过”时，它跑了哪些测试？它改了实现、改了测试，还是跳过了失败的用例？

- **隔离开发环境。** 智能体在 Git 项目的副本上工作，原工作目录保持不变。
- **核对执行结果。** 对照智能体报告的工具调用，查看沙箱外部记录的进程退出码、文件改动和网络连接。
- **比较不同方案。** 在 Playground 中从某一步创建分支，改一条指令，用相同的测试命令比较结果。

## 启动第一个本地沙箱

在 macOS 或 Linux 上进入 Git 项目目录，使用 Node.js 22.16–22.x 或 24 及以上版本。请先查看[环境要求](https://docs.raytracer.si/quickstart)。Windows 支持仍处于实验阶段，详见 [WSL2 指南](https://docs.raytracer.si/windows)。

```sh
npm install -g @raytrace-cli/cli
raytrace doctor
raytrace sandbox create --local --name demo-box
raytrace connect demo-box --claude
```

也可以把第一条命令换成 `pip install raytrace-cli`。[PyPI 包](https://pypi.org/project/raytrace-cli/) 自带 Node.js 运行环境。

首次启动需要几分钟来配置 Linux 虚拟机。按提示在沙箱内登录 Claude Code。沙箱中的 Claude Code 和 Codex 默认跳过操作审批。让智能体接触敏感文件前，请先了解[隔离机制](https://docs.raytracer.si/how-it-works)。

可以先交给智能体一个小任务。

> 运行项目测试。选一个失败的用例，解释原因，列出执行的命令和退出码。不要修改文件。

在本机另开一个终端，打开本地仪表盘。

```sh
raytrace open
```

选中刚才的提示词，在 **Sandbox evidence** 中核对退出码，再打开 **Changes** 检查文件是否有改动。退出终端后沙箱仍会运行。用完后，在本机执行 `raytrace sandbox stop demo-box`。

## 读懂一次执行记录

[交互演示](https://app.raytracer.si/demo) 展示了一个购物车和库存测试失败的示例商城，无需注册或安装。

在 **Tool calls** 中，可以按顺序查看智能体报告的操作，从首次测试失败、检查源码、两次编辑，到最后重新运行测试。

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/images/tool-calls-dark.png">
    <img src="docs/images/tool-calls-light.png" alt="五次工具调用，展示从测试失败、两次编辑到测试通过的过程" width="860">
  </picture>
</p>

在 **Sandbox evidence** 中找到两次实际执行的 `npm test`。第一次退出码为 1，最后一次为 0。各类证据标签的含义见[执行记录指南](https://docs.raytracer.si/reading-a-trace)。

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/images/sandbox-evidence-dark.png">
    <img src="docs/images/sandbox-evidence-light.png" alt="沙箱进程列表，显示两次测试的退出码" width="860">
  </picture>
</p>

## 工作原理

本地沙箱在 Lima 创建的 Linux 虚拟机中通过 gVisor 运行。仪表盘汇总两类记录。智能体集成提供对话和工具调用，独立采集器记录沙箱内实际发生的操作。

```mermaid
flowchart LR
  A[Git 项目] -->|复制| B[沙箱中的智能体]
  B -->|提示词和工具调用| D[仪表盘]
  B -->|系统调用| C[外部采集器]
  C -->|进程、文件和网络连接| D
```

## 支持的智能体

把快速入门中的 `--claude` 换成对应参数即可。省略参数可直接进入沙箱终端。

| 智能体 | 启动参数 | 配置与记录范围 |
| --- | --- | --- |
| Claude Code | `--claude` | [本地登录和记录](https://docs.raytracer.si/local-sandboxes) |
| Codex | `--codex` | 即使提示词未显示，仍可查看[本地沙箱证据](https://docs.raytracer.si/limitations) |
| Gemini CLI | `--gemini` | [认证和配置](https://docs.raytracer.si/gemini) |
| OpenCode | `--opencode` | [模型服务配置](https://docs.raytracer.si/opencode) |
| Hermes Agent | `--hermes` | [查看 CLI 版本支持情况](https://docs.raytracer.si/hermes) |

## 本地还是云端？

| | [本地](https://docs.raytracer.si/local-sandboxes) | [云端](https://docs.raytracer.si/cloud-sandboxes) |
| --- | --- | --- |
| 工作区 | 本机虚拟机中的项目副本 | 将选中的项目文件上传至 RayTrace |
| 仪表盘 | `raytrace open` | [云端仪表盘](https://app.raytracer.si) |
| 查看记录 | 本机用户 | 组织成员 |

## 安全与隐私

本地执行记录保存在 `~/.raytrace`。智能体仍会与模型服务商通信。基础记录功能无需额外的仪表盘密钥。可选的 AI 摘要功能可能会将记录内容发送给配置的服务商，也可以[在本地生成步骤摘要](https://docs.raytracer.si/limitations)。

处理敏感项目前，请先了解[上传范围](https://docs.raytracer.si/cloud#what-is-uploaded)、[文件访问规则](https://docs.raytracer.si/file-policy)和[隐私设置](https://docs.raytracer.si/privacy)。

## 开发指南

[命令参考](https://docs.raytracer.si/commands) · [编辑器集成 (MCP)](https://docs.raytracer.si/integrations) · [SDK](https://docs.raytracer.si/sdk) · [仪表盘](https://docs.raytracer.si/dashboard) · [故障排查](https://docs.raytracer.si/troubleshooting)

## 参与贡献

提交拉取请求前，请阅读[贡献指南](CONTRIBUTING.md)。欢迎查看[待开发功能](https://github.com/RayTrace-Inc/RayTrace/issues?q=is%3Aissue+is%3Aopen+label%3Awanted)或[报告问题](https://github.com/RayTrace-Inc/RayTrace/issues)。

参加实习挑战赛的开发者可以查看[比赛规则](https://github.com/RayTrace-Inc/RayTrace/discussions/186)和[排行榜](https://github.com/RayTrace-Inc/RayTrace/discussions/185)。

## 许可证

[MIT](LICENSE)
