# 端口预览通配符证书续签服务（独立容器 + 与 Caddy 共享挂载卷）

默认 `docker/v3/Caddyfile` 使用 Caddy `on_demand_tls`，每次首次打开新预览子域名都会现场向 Let's Encrypt 申请单域名证书：
- 首次打开通常需要等待 **3～15 秒**；
- 同一主域名每周开启超过 50 个预览会触发 Let's Encrypt 每周 50 张单域名证书的限额。

推荐改用 **独立续签容器 + 共享只读卷** 方案，为 `*.<AA_PREVIEW_DOMAIN>` 自动签发与续签泛域名通配符证书（默认适配**火山引擎 DNS `dns_volcengine`**，也可切换为 `acme.sh` 支持的任意 DNS 服务商）。

## 架构说明

```text
+-------------------------------+         preview-certs (Docker Volume)        +-----------------------------+
| preview-cert-renewer          |  ---- rw /certs/preview.{crt,key} ---->      | caddy (official caddy:2)    |
| (neilpang/acme.sh:latest)     |                                              | ro /etc/caddy/certs         |
|                               |  原子写入 key/cert + 每 12h 检查续签          | caddy-watch-certs.sh 检测变更 |
| 仅需火山云 DNS 记录读写权限     |                                              | 本机 127.0.0.1:2019 热重载   |
+-------------------------------+                                              +-----------------------------+
```

设计要点：
- **最小权限隔离**：续签容器**不需要**挂载 `/var/run/docker.sock`，Caddy 的 Admin API 仅监听容器内部 `127.0.0.1:2019` 不对外暴露；
- **零自定义镜像**：直接使用官方 `caddy:2` 与官方 `neilpang/acme.sh:latest`；
- **原子替换 + 自动热重载**：`preview-cert-renewer.sh` 先写 `.tmp` 再原子 `mv` 替换共享卷里的 `preview.key` / `preview.crt`；`caddy-watch-certs.sh` 检测到指纹变更后自动执行 `caddy reload --force`；
- **首次启动无崩溃循环**：`preview-cert-renewer` 在首次签发完成并写入有效证书后才进入 `healthy` 状态，Caddy 通过 `depends_on: condition: service_healthy` 等待就绪后再启动。

## 配置与启动步骤（火山引擎 DNS）

1. **配置 DNS 泛解析**：
   在火山引擎 DNS 控制台为你的预览域名添加泛解析 A 记录：
   - 记录类型：`A`
   - 主机记录：`*.preview`（对应 `AA_PREVIEW_DOMAIN=preview.v3.agents-anywhere.com`）
   - 记录值：你的服务器公网 IP

2. **创建最小权限火山引擎 IAM 子账号**：
   在火山引擎访问控制（IAM）创建子账号并生成 AccessKey，仅授予该域名所需的 DNS 解析读写权限（如 `DNSFullAccess` 或限定该域名的自定义策略）。

3. **填写 `docker/v3/.env`**：
   ```env
   AA_PREVIEW_ENABLED=true
   AA_PREVIEW_DOMAIN=preview.v3.agents-anywhere.com
   AA_PREVIEW_FRP_SERVER_ADDR=v3.agents-anywhere.com:7000
   AA_PREVIEW_FRP_PLUGIN_SECRET=<强随机密钥>

   AA_PREVIEW_ACME_EMAIL=ops@example.com
   AA_PREVIEW_ACME_DNS=dns_volcengine
   AA_PREVIEW_ACME_SERVER=letsencrypt
   AA_PREVIEW_ACME_DNSSLEEP=30
   Volcengine_ACCESS_KEY_ID=<你的火山云 AccessKey ID>
   Volcengine_SECRET_ACCESS_KEY=<你的火山云 Secret Access Key>
   ```
   > 如需使用其他 DNS 服务商（如 Cloudflare `dns_cf`、阿里云 `dns_ali`、腾讯云 `dns_dp`），修改 `AA_PREVIEW_ACME_DNS` 并在 `compose.preview-wildcard.yml` 中透传对应环境变量即可。

4. **使用 Overlay 启动**：
   ```bash
   cd docker/v3
   docker compose -f compose.yml -f compose.preview-wildcard.yml --profile previews up -d
   ```

5. **查看签发与重载日志**：
   ```bash
   docker compose -f compose.yml -f compose.preview-wildcard.yml --profile previews logs -f preview-cert-renewer caddy
   ```

## 如果已在火山云证书中心手动申请了泛域名证书

无需运行 `preview-cert-renewer`，直接把证书与私钥放进宿主机目录并挂载到 Caddy 的 `/etc/caddy/certs`（命名为 `preview.crt` 和 `preview.key`），Caddy 使用 `Caddyfile.preview-wildcard` + `caddy-watch-certs.sh` 即可在替换证书后自动热重载。
