# 词表与禁用黑话映射（`references/glossary.md`）

本附录为 `apple-ux-writing` 的配套参考，统一 **Agents Anywhere** 全端（Web / Desktop / iOS / Android / 帮助文档）的中英文核心术语，避免同一概念在不同页面出现两三种叫法，并列出面向普通用户时必须替换掉的工程黑话。

---

## 1. 核心产品概念统一译名（全端唯一口径）

### 1.1 四层设置作用域

| 作用域 | 简体中文（`zh-CN`） | English（`en`） | 避坑（禁止混用） |
| --- | --- | --- | --- |
| 当前客户端 / 前端设置 | **此应用** | **This App** | ❌ 本地设置（易与本机电脑混淆） |
| 登录账号 / 云端同步设置 | **账号与云端** | **Account & Cloud** | ❌ 远程设置（易与远端设备混淆） |
| 单台工作电脑设置 | **设备设置** | **Device Settings** | ❌ Connector 设置 |
| 单个 Coding Agent 设置 | **Agent 设置** | **Agent Settings** | ❌ Runtime 设置 |

### 1.2 两套加密与信任级别（严禁混用同一词）

| 概念 | 简体中文（`zh-CN`） | English（`en`） | 一句话界定 |
| --- | --- | --- | --- |
| 远程访问 · 标准档 | **标准保护** | **Standard Protection** | 传输加密、云端不存对话正文，免配对即开即用（❌ 严禁叫「没有加密」「明文模式」） |
| 远程访问 · 零信任档 | **端到端加密** | **End-to-End Encryption** | 连服务器也无法读取标题、目录与文件，需核对安全码配对 |
| 账号云同步口令加密 | **同步加密（PIN）** | **Sync Encryption (PIN)** | 仅保护同步在云端的模型密钥与 Orches 数据（与设备加密隧道区分） |
| Desktop / 原生 App 信任态 | **已验证应用** | **Verified App** | 可替代仅靠“绿锁”二字的无解释呈现 |
| 浏览器访问信任态 | **网页端** | **Web Browser** | 可替代仅靠“灰锁”二字的无解释呈现 |
| 8 位 SAS 核对码 | **安全码** | **Security Code** | ❌ 严禁在 UI 叫「SAS 码」「Crockford 码」 |
| 已配对客户端白名单 | **已允许访问的设备** | **Approved Devices** | ❌ 白名单 / 客户端公钥列表 |

### 1.3 核心功能模块

| 模块 | 简体中文（`zh-CN`） | English（`en`） | 备注 |
| --- | --- | --- | --- |
| 统一模型凭据存储 | **模型凭据** | **Model Credentials** | 涵盖托管服务（Tokens Anywhere）与自定义供应商（BYOK） |
| 模型凭据推送给 Agent | **分发到设备** / **更新配置** | **Apply to Devices** / **Update** | ❌ 显式下发 / 覆写落盘 |
| 端口转发远程访问 | **端口预览** | **Port Previews** | ❌ FRP 穿透 / 内网隧道 |
| 限额文件云盘 | **云盘** | **Cloud Drive** | 临时大附件区固定显示为「临时中转 / Transfers」 |
| 跨设备编排能力 | **Orches 编排** | **Orches** | 不强制翻译品牌名 |
| 允许外部 MCP 调度 | **外部工具控制**（副标题可提 MCP） | **External Tool Control** | 避免非极客用户首眼只看到 `MCP` 缩写 |
| 运行中插话 / 排队 | **排队发送** / **插话引导** | **Queue** / **Steer** | 保持全局统一 |
| 跨 Agent 交接上下文 | **交接给其他 Agent** | **Hand Off to Another Agent** | — |

---

## 2. 禁用工程黑话 → 用户白话映射表

> 适用范围：所有面向普通用户的页面、弹窗、提示条与帮助中心。
> 例外：**开发者选项**、**管理员后台（`/admin`）**、**命令行帮助**与**安全架构白皮书**中可按需使用精确技术术语。

| ❌ 界面禁用（工程黑话） | ✅ 替换为（用户白话） |
| --- | --- |
| 本地优先保存 | 保存在这台电脑上（离线也能用） |
| 显式下发 / 写入原生配置 | 一键配置到选中的 Agent（不会改动其他 Agent） |
| 零正文落盘 / 不落盘存储 | 云端不保存你的对话内容与文件 |
| 服务端可见元数据 | 服务器可见会话标题与文件夹名称 |
| 没有加密 / 明文模式 | 标准保护（传输全程加密） |
| Noise_IK / X25519 / AES-256-GCM / KEK / DEK | *(直接删除，收进「了解安全技术细节…」白皮书)* |
| Commit-Reveal / SAS 核对码 | 安全码验证 / 核对 8 位安全码 |
| 公钥白名单 / 撤销 peer | 已允许访问的设备 / 移除设备 |
| state.db / IndexedDB / 浏览器保险库 | 本机设备 / 当前浏览器数据 |
| FRP 内网穿透 / 预览槽位 | 端口预览 / 临时预览链接 |
| VFS / 云端虚拟文件系统 | Orches 工作区文件 |
| 三路指纹同步 / tombstone | 自动跨设备同步 |
| `locked_by_other_writer` | 这条对话正在另一个窗口中使用（当前为只读） |
| `turn_running` | Agent 正在回复中 |
| `aa.max_devices` / `aa.drive_quota_mb` | 最多可连接设备数 / 云盘空间 |

---

## 3. 高频按钮动词标准库

避免在弹窗主操作中使用模糊的 `确定` / `OK` / `提交` / `Submit` / `执行`，统一选用具体动词：

| 场景 | 简体中文主按钮 | English Primary Button | 次按钮（取消/暂缓） |
| --- | --- | --- | --- |
| 开启标准远程访问 | `以标准保护开启` | `Turn On Standard Protection` | `暂不开启，仅本机使用` / `Not Now` |
| 开启端到端加密 | `以端到端加密开启` | `Turn On End-to-End Encryption` | `取消` / `Cancel` |
| 核对安全码一致 | `安全码一致，允许连接` | `Codes Match, Allow` | `不一致，拒绝` / `Don't Match` |
| 移除已配对设备 | `移除设备` | `Remove Device` | `取消` / `Cancel` |
| 撤销外部 OAuth 授权 | `撤销授权` | `Revoke Access` | `取消` / `Cancel` |
| 忘记 PIN 清空重置 | `清空并重置` | `Erase and Reset` | `取消` / `Cancel` |
| 恢复出厂设置 | `恢复出厂设置` | `Reset App` | `取消` / `Cancel` |
| 批量下发模型凭据 | `应用到 {count} 个 Agent` | `Apply to {count} Agents` | `取消` / `Cancel` |
| 更新过期凭据 | `更新 {count} 个 Agent` | `Update {count} Agents` | `稍后再说` / `Later` |
| 跨层跳转设备设置 | `打开设备设置` | `Open Device Settings` | — |
| 断线重连 / 加载失败 | `重试` | `Retry` | `查看详情` / `Details` |

---

## 4. 快捷审查口诀（写完任意一句 UI 文案前默念 3 秒）

1. **我妈 / 非本项目工程师能一眼看懂这句吗？** 看不懂 → 砍掉实现词。
2. **用户能 3 秒看出“选它的好处”和“代价”吗？** 看不出 → 把结果和限制放第一句。
3. **删掉一半字意思还在吗？** 在 → 直接删掉那一半。
