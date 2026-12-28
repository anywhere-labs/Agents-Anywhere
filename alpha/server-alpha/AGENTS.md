# Server 开发指南

控制面管理身份、设备访问、分享、云盘、群组和推送。接手需求先问清谁能访问哪份数据、授权何时失效、拒绝后客户端如何恢复。路径和命令均相对本目录。

## 沿请求找代码

| 任务 | 入口与职责 |
| --- | --- |
| HTTP、SSE 或 MeshCall 接口 | [HTTP 路由](aa_control/api/)、[RPC](aa_control/rpc/) 做入参校验、认证依赖装配、错误和响应映射。不同入口复用领域规则。 |
| 设备授权、分享和群组 | [领域服务](aa_control/services/)，例如 [tunnel_service.py](aa_control/services/tunnel_service.py) 和 [chat](aa_control/services/chat/)。入口认证后仍须校验对象归属、成员权限和当前授权。 |
| SQL、缓存、存储与推送 | SQL 按领域放在 [repos](aa_control/infra/db/repos/)，由 [repositories.py](aa_control/infra/db/repositories.py) 组合。Redis、对象存储和系统推送在 [infra](aa_control/infra/)。 |
| 共享模型和启动配置 | [core](aa_control/core/) 保持独立，不能依赖 HTTP、RPC、数据库或缓存框架。服务层不反向依赖 API，见[分层测试](tests/test_architecture.py)。 |

对外返回稳定的错误码，避免一次设备离线让无关功能一起失效。涉及多实例、异步投递或重试时，验证失败重试不会重复执行，权限撤销后已有订阅和后续请求都不能继续越权访问。

## 安全和滚动升级

- 保留[启动校验](aa_control/core/config.py)。`AA_CONTROL_SECRET` 不能缺省、使用占位符或短于 16 个字符。携带凭据时 `AA_CONTROL_CORS_ORIGINS` 禁止 `*`。`AA_CONTROL_ALLOW_INSECURE_DEFAULTS=1` 仅用于显式配置为回环地址的本地开发。
- [预览域名授权](aa_control/api/previews.py)的 `/internal/previews/tls-ask` 在缺少 `AA_CONTROL_PREVIEW_TLS_ASK_SECRET` 时必须拒绝请求并返回 403。不能跳过检查。
- [Alembic 迁移](migrations/versions/) 先扩后缩。新增表或可空、有安全默认值的列，让旧实例继续读写。合并前检查最新 revision 和 `down_revision`，保持单一迁移链。不要改写已发布的迁移。
- 修改接口后先运行 `MESHCALL_STRICT=1 uv run python scripts/export_contracts.py`，提交 `generated/` 快照并同步受影响的客户端。验证旧请求、缺失新字段的响应和权限不足时的行为。

## 验证前先核对测试库

**[测试夹具](tests/conftest.py) 会删除并重建表、清空所选 Redis 库。** 不得传入开发或生产连接。完整集成验证使用一次性 PostgreSQL（库名含 `test`）和独占测试 Redis，分别通过 `AA_CONTROL_TEST_DB_URL`、`AA_CONTROL_TEST_REDIS_URL` 指定。未设置时相应夹具使用内存 SQLite 或 FakeRedis，不能据此声称通过真实迁移、锁或跨进程验证。

```bash
uv run ruff check aa_control migrations scripts tests
MESHCALL_STRICT=1 uv run python scripts/export_contracts.py --check
MESHCALL_STRICT=1 uv run pytest -q
```
