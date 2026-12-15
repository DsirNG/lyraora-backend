# MCP Modules

The backend exposes five separate MCP capabilities:

```text
integration.mcp.blog      -> /api/mcp            -> local blog authorization and article CRUD
integration.mcp.csdn      -> /api/mcp/csdn       -> CSDN QR authorization and sync of owned posts
integration.mcp.dual      -> /api/mcp/dual       -> composite publish_to_both workflow
integration.mcp.juejin    -> /api/mcp/juejin     -> Juejin account status and owned-post publish
integration.mcp.wechat_mp -> /api/mcp/wechat_mp  -> WeChat Official Account draft sync of owned posts
```

Every entry above is declared once in
`workers/services/platform-integration/src/interfaces/mcp-platform-catalog.ts`;
the transport path check, the OAuth resource scopes, the enable flag and the
`initialize` server name all derive from that table, so adding a platform is one
catalog entry plus its tool list.

The first two are complete, independent platform capabilities. The CSDN module
owns its authorization, encrypted credentials, image handling, Markdown
conversion, HTTP publisher, and sync application service. Users authorize a
platform in the website through `workers/browser-extension`, which reads the
platform session in the user's own browser and hands it over once; the page
never sees the cookies and the worker never drives a browser. The dual
endpoint is a thin application-level composition: it creates and publishes the
local article, then asks the CSDN application service to synchronize the same
owned post. The Juejin module mirrors the CSDN module's shape: per-user
encrypted credentials, an HTTP publisher over juejin.cn content_api
(draft create + publish), and a sync application service. Neither platform
module reads the other's
credentials. Client authorization is shared OAuth infrastructure only; each
request is mapped to the consenting DinQorAI user and the business flows
remain separate.
