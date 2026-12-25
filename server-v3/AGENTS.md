# Agents Anywhere v3 Control Plane (`server-v3`) — Agent Guidelines

`server-v3/` 是 v3 控制面服务端（Python 3.12、FastAPI、PostgreSQL、Redis、Alembic、`uv`、`loguru`、`httpx`），负责账号/OIDC、设备路由发票与隧道授权、设备共享、云盘短链、端口预览网关校验以及 APNs / JPush / Web Push 推送。

## 目录职责地图

| 目录 | 职责与边界 |
| --- | --- |
| `aa_control/api/` | 13 组 FastAPI HTTP/SSE 路由与鉴权依赖（`deps.py`）；仅做入参校验与响应映射，业务逻辑全部下沉至 `services/`。 |
| `aa_control/rpc/` | `control_service.py`（`@service("aa.v3.Control")` 18 个 MeshCall RPC）：主循环编排、异常码翻译（离线设备映射 `device_offline` 防熔断）与优雅停机标志。 |
| `aa_control/services/` | 12 个领域服务（账号/OIDC、设备与加密摘要剥离、隧道/协作者 ACL、共享、云盘预签名与短链、Orches 同步与密钥信封、端口预览、推送与灵动岛、Cloud MCP）。 |
| `aa_control/core/` | 不可变配置（`config.py` 安全启动硬墙）、JWT/加密工具、权限/配额、结构化错误码与共享模型。 |
| `aa_control/infra/db/repos/` | 按领域拆分的 10 个 Repository Mixin（`users`、`devices`、`shares`、`mcp`、`drive`、`drive_fs`、`assistant`、`providers`、`previews`、`system`）+ `rows.py`；由 `repositories.py` 薄门面组合导出。 |
| `aa_control/infra/push/` | 平台推送与灵动岛通道实现（`apns`、`jpush`、`webpush`、`dispatcher`、`worker`、`payload` 加密常量重建防泄露）。 |
| `aa_control/infra/` | 其余基础设施：`redis_store.py`（原子 Lua 状态与 PubSub）、`router_pool.py`（MeshCall 边池连接与服务托管）、`object_store.py`（S3/RustFS）、`oidc.py`、`tokens_client.py`。 |
| `migrations/versions/` & `generated/` | 线性 Expand-First Alembic 迁移（`v3_1.py`..`v3_11.py`）与自动导出的 `aa-v3-control.meshcall.json` / `openapi.json`。 |

## 好例子与反例（先看邻居再动手）

新增接口、业务域或数据访问时，**照好例子组织分层，禁止继续向反例大文件追加**：

- **好例子（照着写）**：
  - HTTP 路由层 → 照 `aa_control/api/shares.py`（112 行）或 `aa_control/api/push.py`（139 行）写：只负责入参校验、鉴权依赖装配和响应映射，业务逻辑全部下沉到 Service。
  - 领域服务层 → 照 `aa_control/services/tunnel_service.py`（173 行）或 `aa_control/services/push_service.py`（347 行）写：单一领域职责、显式依赖注入、可脱离 FastAPI 独立测试。
  - 数据访问层 → 照 `aa_control/infra/db/repos/<domain>.py`（`users.py`、`devices.py`、`shares.py`、`mcp.py`、`drive.py`、`drive_fs.py`、`assistant.py`、`providers.py`、`previews.py`、`system.py` + `rows.py`）写：`aa_control/infra/db/repositories.py` 仅作薄组合门面（`ControlRepository` 继承各领域 Mixin 并 re-export 行类型），具体 SQL 持久化按领域拆分。
- **反例（历史大文件，禁止继续膨胀）**：
  - `aa_control/infra/db/admin_repository.py`（1661 行，管理台统计与查询）
  - `aa_control/services/auth_service.py`（1579 行）
  - `aa_control/services/assistant_service.py`（1412 行）

## 领域数据访问抽屉与「碰了就搬一块」

- **领域数据访问目录**：`aa_control/infra/db/repos/`
  - `aa_control/infra/db/repositories.py` 已收敛为薄组合门面；新增领域表或修改数据访问逻辑时，**直接落入对应的 `aa_control/infra/db/repos/<domain>.py`**（行类型与共享低层 SQL 辅助放 `repos/rows.py`），再在 `repositories.py` 的 `ControlRepository` 中组合导出，不要把 SQL 写回门面文件。
- **碰了就搬一块**：任何 PR 若改动 `>1500` 行文件超过 50 行，顺手把本次涉及的完整职责迁进独立模块。
- **单向分层**：保持 `core` & `infra` ← `services` ← `api` & `rpc` 单向依赖（由 `tests/test_architecture.py` 守护），禁止底层反引上层。

## 硬墙：安全默认值（配错即事故，启动/请求必须直接失败）

以下安全配置属于硬墙，**严禁降级为静默回退或空值跳过**：

1. **`AA_CONTROL_SECRET`**：`ControlSettings.from_env()` 禁止缺省回退到开发硬编码串或 `.env.example` 占位符；生产必须显式提供 ≥16 字符的非占位符密钥（仅本机开发在 `127.0.0.1`/`localhost` 显式设 `AA_CONTROL_ALLOW_INSECURE_DEFAULTS=1` 才放行）。
2. **`AA_CONTROL_CORS_ORIGINS`**：`CORSMiddleware` 开启了 `allow_credentials=True`，默认不再回退为 `"*"`（缺省仅派生自 `AA_CONTROL_WEB_ORIGIN` / `AA_CONTROL_PUBLIC_ORIGIN`），显式传入 `"*"` 启动即报错（除非 `AA_CONTROL_ALLOW_INSECURE_DEFAULTS=1`）。
3. **`/internal/previews/tls-ask` 鉴权**：`AA_CONTROL_PREVIEW_TLS_ASK_SECRET` 未配置时必须 **fail-closed 返回 403**（`tls_ask_secret_unconfigured`），严禁空值跳过校验。

## 数据库与契约约束

- **Expand-First 迁移**：`migrations/versions/v3_N.py` 仅允许新增表或可空 / 带默认值列，保证滚动升级期间旧实例兼容。
- **测试库隔离**：`AA_CONTROL_TEST_DB_URL` 只能指向名字含 `test` 的一次性库，严禁指向开发或生产库（不设环境变量时 `pytest` 默认走内存 SQLite + FakeRedis）。
- **不提交 lockfile**：禁止提交 `uv.lock`。

## 验证命令

```bash
uv run ruff check aa_control migrations scripts tests
MESHCALL_STRICT=1 uv run python scripts/export_contracts.py --check
MESHCALL_STRICT=1 uv run pytest -q
```
