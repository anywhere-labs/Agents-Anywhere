# 在 Alpha 开发和验证

先读[仓库分工和通用要求](../AGENTS.md)，再读所改模块的指南。下文的脚本从**仓库根目录**执行。各端指南的路径和命令从**该端目录**算起。

## 先确认改动落在哪个通道

开发、复现和验证用同一份 Alpha 代码。不要到对应的 Stable 目录补另一份改动。外部贡献者的 PR 只能修改 `alpha/**`，由 [Alpha PR Gate](../.github/workflows/alpha-pr-gate.yml) 检查。需要根目录变更时向维护者说明。

| 模块 | 开发入口 | 通道配置（相对模块目录） |
| --- | --- | --- |
| Connector 与 TypeScript Orches CLI | [connector-alpha](connector-alpha/AGENTS.md) | `src/common/channel.ts` |
| Server | [server-alpha](server-alpha/AGENTS.md) | `aa_control/core/channel.py` |
| Web 与移动端嵌入页 | [web-alpha](web-alpha/AGENTS.md) | `lib/channel.ts` |
| Desktop | [desktop-alpha](desktop-alpha/AGENTS.md) | `src/main/channel.ts`、`config.json` |
| iOS | [ios-alpha](ios-alpha/AGENTS.md) | `Config/Channel.xcconfig` |
| Android | [android-alpha](android-alpha/AGENTS.md) | `channel.properties` |

- 业务代码和测试通过通道配置读取域名、包名、端口、数据目录、深链和服务发现标识。测试默认行为时读当前通道的默认值，测试差异时显式指定 `alpha` 或 `release`。不要把某个通道的字面量写进共享实现。
- 桌面导出、移动嵌入包、生成的客户端和依赖都取同一通道。契约和测试向量在 `alpha/contracts/`。修改 Orches 帮助时改 `alpha/skills/agents-anywhere/` 源文，再用 Connector 的同步脚本生成并核对两端产物。
- 首次使用 AAP 时运行 `git submodule update --init --recursive -- alpha/vendor/aap` 和 `node scripts/build-aap.mjs alpha`。两通道的子模块各自锁定上游提交，不能互相覆盖。切换分支后先核对本地子模块有没有未提交修改。
- 改各端 `AGENTS.md` 时用模块相对路径，确保将来同步后命令仍然有效。通道之间目录名有差异的步骤留在本页。

## 按改动验证

启动方式见 [Alpha 快速上手](README.md)。可用 `node scripts/alpha-dev.mjs --help` 查看入口，用 `node scripts/alpha-dev.mjs orches status` 确认本机连接。两版并存时先核对窗口、数据目录和服务地址，避免在正式环境复现问题。

- Desktop 检查前先在 `alpha/connector-alpha/` 构建 Connector。移动端嵌入页从 `alpha/web-alpha/` 导出。
- iOS 的[发布预检](ios-alpha/scripts/preflight-release.sh)仍从 `alpha/web-v3` 查找源文件。即使设置 `AA_WEB_BUNDLE_DIR`，时间比较也可能中断。Alpha 验证请在 `alpha/web-alpha/` 重新导出，检查 `out-mobile/index.html` 和 `out-mobile/_next/`，再按 iOS 指南单独跑契约和核心测试。单项检查不能替代完整发布预检。
- Codex 桥接在 `alpha/codex-bridge-alpha/`，进入该目录运行 `go vet ./... && go test -race ./...`。其他模块见表中指南。核对 [Alpha CI](../.github/workflows/alpha-ci.yml) 实际检查范围，尤其注意 iOS 需手动触发、Android 的自动检查不覆盖整包和真机。
- 每次改动后从仓库根目录核对通道隔离和同步工具。

```bash
node scripts/alpha-sync.mjs check
node --test scripts/alpha-sync.test.mjs
```

## 维护者同步与部署

用 `node scripts/alpha-sync.mjs status` 看分歧，`node scripts/alpha-sync.mjs diff --module web` 看某一端的差异。只有发版或明确获准时才把验证通过的改动同步回 Stable。先用 `node scripts/alpha-sync.mjs promote --dry-run` 预演，按批准范围使用 `--module` 或 `--file`。反向同步用 `pull`，同样先预演。

受保护文件和模块映射以 [同步脚本](../scripts/alpha-sync.mjs) 为准。依赖变更和删除需单独核对，不要手改 `.alpha-sync-manifest.json` 或复制通道身份文件。同步退出码 `2` 表示三方冲突，查看两侧真实改动并解决冲突后重查 `check`、`status` 和两端测试。部署步骤见 [Alpha README](README.md)，部署后核对 `/healthz` 的状态和通道。

### Orches Skill

日常修改 `alpha/skills/agents-anywhere/` 中的 `SKILL.md` 和 `references/tools.md` 两份原文。在仓库根目录运行以下命令，连同生成的 Connector 和 Web 文件一起提交。

```bash
node alpha/connector-alpha/scripts/sync-orches-skill.mjs generate
node alpha/connector-alpha/scripts/sync-orches-skill.mjs check
node scripts/alpha-sync.mjs promote --module orches-skill --dry-run
```

全量同步会同时处理原文和内嵌文本。`--module orches-skill` 只同步原文。若只同步这个模块，请核对目标通道的原文，再在目标通道重新生成并校验内嵌文本。

Stable 运行 `node connector-v3/scripts/sync-orches-skill.mjs check`。如果仍保留 Go CLI，它的内嵌资源由 Stable 单独生成。检查发现差异时，核对原文后运行 `node connector-v3/scripts/sync-orches-skill.mjs generate`，再执行检查。

首次基线取自 `1b4972492^` 中的 Stable 原文，两个 Git blob 均与当时清单的 `base_commit` 一致。此后沿用清单中的逐文件基线。若双方都有改动且无法验证基线，先核对 Git 历史再处理冲突。
