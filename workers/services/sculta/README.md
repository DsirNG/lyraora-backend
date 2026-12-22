# Sculta 内部建模服务

服务使用独立的 Wrangler 配置 sculta-ee3629，账号 ID 写入本地 .deploy.env 的 CF_SCULTA_ACCOUNT_ID。保持 workers_dev 开启、preview_urls 关闭。Agent 通过 SCULTA_SERVICE_URL 调用 /v1/glb 和 /v1/stl，使用专用的 x-dinqor-service-token。部署脚本从集群密钥派生 Sculta 专用令牌，分别写入 Agent 的 SCULTA_SERVICE_TOKEN 和此服务的 INTERNAL_SERVICE_TOKEN。不要把集群密钥部署到建模服务。浏览器通过需要登录的 POST /api/agent/models/export 发起导出，不能直接调用此服务。

在 services/sculta 下运行 npm ci --ignore-scripts 和 npm test。此包使用独立的 package-lock.json，根目录的 pnpm check 不包含这里的测试。首次创建 Worker 时先用 --only sculta --skip-secrets --skip-migrations --skip-bootstrap 部署拒绝所有未授权调用的版本，再去掉 --skip-secrets 同步凭据。验证后部署 agent。使用账户默认 CPU 限额。

POST /v1/glb 或 /v1/stl 接收包含 parts 和可选 color 的 JSON。尺寸为毫米，Z 轴朝上，最多 20 个基元。示例见 tests/mesh.test.mjs。仅允许数值化的几何参数，不接受 Pipe 脚本。GLB 使用米，STL 的坐标按毫米解释。预览和下载会从会话内保存的参数重新生成。导出成功不保证适合打印。

服务端依赖 [sculta-3d](https://github.com/wrong-nebula/sculta) 0.4.7。有关再分发的许可条件，请查看上游许可证。
