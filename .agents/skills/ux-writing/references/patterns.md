# 场景与双语示例

以下示例假设对应功能已经实现。使用时核实对象、权限、恢复条件和可用按钮。

| 场景 | 简体中文 | English |
| --- | --- | --- |
| 首次使用 | 还没有项目。创建后可以邀请成员。〔创建项目〕 | No projects yet. Create one to invite members. [Create project] |
| 筛选为空 | 没有符合条件的项目。〔清除筛选〕 | No projects match these filters. [Clear filters] |
| 保存失败，草稿仍在 | 未能保存。草稿已保存在这台设备上。〔重新保存〕 | Couldn’t save changes. Your draft is still on this device. [Try again] |
| 设置入口在别处 | 在系统设置中允许相机访问，才能扫描二维码。〔打开系统设置〕 | Allow camera access in system settings to scan a QR code. [Open system settings] |
| 不可撤销 | 永久删除「{name}」？所有成员都将失去访问权限。删除后无法恢复。〔取消〕〔永久删除〕 | Permanently delete “{name}”? Everyone will lose access. You can’t undo this. [Cancel] [Delete permanently] |

## 容易混淆的决定

- 「从列表移除」和「永久删除文件」影响范围不同。并排出现时把差别写进按钮，别让两个按钮都叫「删除」。
- 付款结果未知时，先引导查看订单状态。只有确认未扣款且可以安全重试，才允许再次付款。
- 在权限请求前说明实际目的。例如「允许访问所选照片，用于更换头像」。只有界面确实支持选取部分照片时才写「所选」。
- 若选项差异在于谁能读到内容，分别写明设备、管理员和服务提供方的权限。把换机时是否需要重新验证和丢失密钥后能否恢复放在选择旁。

## 从设置到帮助文章

以「离线阅读」为例，开关说明可写「下载收藏的文章，没网时也能读。下载的文章会占用设备空间。」帮助文章再解释适用范围、下载条件、如何确认下载完成，以及关闭开关是否清除已下载的副本。直接核对产品行为后再回答最后一项。
