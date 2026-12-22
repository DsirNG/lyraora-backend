# 微信贴图的本地记录

MCP 的 `sync_wechat_pictures_to_draft` 需要 `blog:write` 和 `wechat_mp:publish`。站内 Agent 继续使用已确认的预览。两个入口以用户、公众号、标题、文案和有序素材 ID 计算同一个指纹。

Platform 通过已鉴权的 `/internal/platform-integration/mcp/blog` 操作 `wechat-picture-v1` 请求 Content 校验素材归属、创建本地草稿并登记同步。Content 在现有文章幂等键中保留 `wxpic:<appId>:<fingerprint>`，正文包含贴图标记、按序排列的媒体库图片和文案。微信重试时只使用当前用户的媒体库原图。Content 取得发布记录租约后调用 `/internal/platform-integration/v1/wechat-pictures/deliver`。该路径只投递原生 newspic 草稿。首次成功和重复调用返回同一 localPostId，失败后可在文章管理中重试。明确重新同步会新增微信草稿，保留原草稿。

## 分类与标签

创建本地文章前调用 `list_categories`，从返回的 `categories` 中选择已有分类的 `id` 作为 `categoryId`。未提供分类、分类为空或不存在时，创建失败，不投递微信。可选的 `tags` 最多 8 个。已有贴图使用 `postId` 关联时沿用站内分类和标签，修改元数据请调用 `update_post`。

分类全站共享。管理员可向 `POST /api/admin/blog/categories` 提交 `{"id":"robotics","name":"机器人"}`。分类标识需以小写英文字母开头，只含小写字母、数字、短横线或下划线，最长 50 个字符。重复标识或名称返回 409。普通 MCP 写权限不能创建全站分类。

## 已有文章与手动贴图

编辑器选择贴图并保存后，微信同步读取本地正文和当前账号的媒体库原图，按正文顺序创建 newspic。管理页判为贴图的多图短文也使用此路径。若需按普通文章发送，请在编辑器明确选择文章类型并保存。外链图片需要先存入本人媒体库。

向 `sync_wechat_pictures_to_draft` 传入 `postId` 时，标题、文案和素材顺序须与已有贴图一致。若不传，系统按内容指纹创建或复用本地文章。微信同步不会改变本站公开状态。只有明确需要公开本站文章时才调用 `update_post` 并传入 `status: 1`。传入 `status: 0` 可转回草稿。

## 历史补录

使用原用户和原公众号，向 `sync_wechat_pictures_to_draft` 提交原参数。示例中的素材编号需替换为原始有序编号。

```json
{"title":"原标题","caption":"原文案","assetIds":[8,3],"categoryId":"ai","restoreOnly":true}
```

旧版站内 Agent 还需提供原 `previewId`，通过微信只读接口核对草稿。已经无法读回的随机预览不能自动确认。旧版强制发送如果没有保存随机预览编号，也无法可靠匹配。补录不调用新增草稿接口，不允许同时传 force。历史表没有原文和本地素材编号，不能仅凭微信素材编号重建文章。

已有本地文章和站外记录时，可通过博客 MCP 的 `mark_post_synced` 仅登记关联。支持 wechat_mp、csdn、juejin。微信草稿传入原草稿编号和 `delivery: "draft"`。微信正式文章需传 `delivery: "published"` 和微信文章链接。已有成功记录时须使用相同的 externalId，投递中禁止覆盖。

## 登记发布链接

在本地文章的同步弹窗中填写微信正式文章链接。也可通过博客 MCP 的 `update_post` 提交以下字段。

```json
{"postId":17,"wechatExternalId":"原同步回执中的 externalId","wechatPublishedUrl":"https://mp.weixin.qq.com/s/example"}
```

仅更新当前用户对应的成功回执。平台本地文章仍保持原来的公开状态。链接由用户确认，系统校验域名和文章路径，未向微信核实正文。登记后禁止将该回执覆盖回草稿。

发布时先更新 Content、再更新 Platform、最后更新 Agent 和前端。无需新增数据库迁移。
