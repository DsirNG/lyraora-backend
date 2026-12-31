/** Additional public business notices shared by the API language boundary. */
export const businessNotices: Record<string, string> = Object.fromEntries(`
请先在本站公开文章，或取消勾选附加原文链接|Publish the article on Lyraora first or turn off the original article link.
模型供应商管理未启用，请在管理端“模型接入与默认回退”中开启模型网关|Model provider management is disabled. Enable the model gateway in the administration model connection settings.
Agent 写入端由部署配置固定，不能通过服务治理切换|The Agent writer is fixed by the deployment and cannot be changed in service settings
Agent 写入端配置不完整|The Agent writer configuration is incomplete
Agent 监控地址未全部确认，请核对服务注册表|Some Agent monitoring endpoints could not be confirmed. Check the service registry
日志来源无效|Invalid log source
历史日志仅供查阅|Archived logs are read-only
日志清理范围无效|Invalid log retention period
管理日志服务暂不可用|The admin log service is temporarily unavailable
日志查询已达每日上限|The daily log query limit has been reached
日志查询参数无效|Invalid log query parameters
云凭证导入失败|Cloud credential import failed
云凭证服务尚未配置|Cloud credential service is not configured
号码认证已绑定云凭证，请刷新查看|Phone verification already has a cloud credential binding. Refresh to view it
云凭证服务暂不可用|Cloud credential service is temporarily unavailable
云凭证格式无效|Invalid cloud credential format
没有可导入的号码认证凭证|No legacy phone verification credentials are available to import
请通过登录完成身份验证，未注册账号将自动创建|Sign in to verify your identity. New accounts are created automatically
手机号登录尚未配置|Phone login is not configured
请输入正确的中国大陆手机号|Enter a valid mainland China mobile number
请先同意手机号登录协议|Accept the phone login agreements first
短信服务暂不可用，请稍后重试|SMS service is unavailable. Please try again later
请求格式不正确|Invalid request format
域名商管理暂不可用|Registrar account management is temporarily unavailable
控制台地址无效|Invalid console URL
控制台地址必须是 HTTPS 且不含账号密码|The console URL must use HTTPS without embedded credentials
域名商参数格式不正确|Invalid registrar account parameters
请填写域名商名称、登录账号及有效通知邮箱|Enter a registrar name, login account and valid notification email
清除密码参数无效|Invalid clear-password option
不能同时设置和清除密码|A password cannot be set and cleared in the same request
域名商不存在|Registrar account not found
密码加密暂不可用，请检查服务加密配置|Password encryption is unavailable. Check the service encryption configuration
域名商账号重复、记录已更新或已达上限，请刷新后重试|Duplicate registrar account, stale revision or account limit reached. Refresh and retry
未保存密码|No password has been saved
密码暂不可读取，请重新保存密码|The password cannot be read. Save the password again
域名商仍有关联域名或记录已更新，请先解除关联并刷新|This account still has linked domains or its revision has changed. Unlink domains and refresh
请选择有效域名商|Choose a valid registrar account
所选域名商不存在，请刷新后重试|The selected registrar account no longer exists. Refresh and retry
请先新增并选择域名商|Add and select a registrar account first
域名管理暂不可用，请检查服务及数据库迁移|Domain management is unavailable. Check the service and database migrations
域名参数格式不正确|Invalid domain parameters
请提供域名列表|Provide a list of domains
请至少输入一个有效域名|Enter at least one valid domain
单次最多批量添加 100 个域名|You can add up to 100 domains at once
请输入登录密码|Enter your login password
管理员密码验证失败|Admin password verification failed
请选择要查看的密钥字段|Select a secret field to view
消息 ID 无效|Invalid message ID
对话已变化或包含工具执行记录，请刷新后使用分支编辑|The conversation changed or contains tool records. Refresh and edit in a new branch.
轮次标识无效|Invalid turn identifier
补充指令过长|Additional instructions are too long
补充指令或轮次无效|Invalid instructions or turn
当前轮次无法接收补充指令，请检查执行状态或稍后重新发送|This turn cannot accept instructions. Check its status or retry later.
无法恢复本轮原始请求，请重新发送|Could not restore the original request. Please resend it.
轮次无效|Invalid run version
草稿请求缺少幂等标识|Missing draft request idempotency key
系列计划请求缺少幂等标识|Missing series request idempotency key
停止请求与当前轮次不匹配，请刷新后重试|The stop request is for another turn. Refresh and try again.
工具执行状态已变化，请先核对执行记录|Tool execution changed. Check its records before continuing.
工具执行结果暂时无法确认，请先核对操作记录，避免重复操作。|Tool outcome is unconfirmed. Check the activity log before trying again.
对话正在执行中，请先停止后再编辑|Conversation is running; stop it before editing
消息不存在|Message not found
请输入有效域名（国际化域名请使用 Punycode）|Enter a valid domain name; use Punycode for internationalized domains
续期开放日期不能晚于到期日期|The renewal opening date must not be later than the expiry date
续期地址无效|Invalid renewal URL
续期地址必须使用 HTTPS 且不含凭据|The renewal URL must use HTTPS without credentials
请选择提醒状态|Select a reminder status
版本号无效|Invalid revision
域名重复、记录已变更、正在发送或已达 1000 条上限，请刷新后重试|Duplicate domain, stale record, delivery in progress, or the 1000-record limit reached. Refresh and retry
记录已变更或正在发送，请刷新后重试|The record has changed or delivery is in progress. Refresh and retry

服务登记不存在|Service registration not found
服务参数无效；健康地址须使用允许域名内的 HTTPS 地址，周期 60–3600 秒，失败阈值 1–10 次|Invalid service parameters. Use an allowed HTTPS health URL, an interval of 60–3600 seconds, and a failure threshold of 1–10
服务名称和环境重复、登记数已达上限，或记录已更新，请刷新后重试|Duplicate service and environment, registration limit reached, or stale revision. Refresh and retry

文件名无效|Invalid filename
未核实可编辑的 Word 表格，未发布文件卡。请用原生表格重建并回读检查。|Could not verify an editable Word table. The file card was withheld. Rebuild the table with native Word cells and check the saved file.
接口不存在|Endpoint not found
请求内容为空|Request body is required
存储服务暂不可用|Storage service is temporarily unavailable
存储文件标识无效|Invalid storage file identity
存储服务返回无效结果|Invalid storage service result
下载地址无效|Invalid download URL
请使用有效的图片素材 ID|Provide a valid image asset ID.
附件与素材合计最多 10 个，请分批处理|Process attachments and images in batches of up to 10.
附件、消息原文与素材合计最多 10 个，请分批处理|Process attachments, raw messages, and images in batches of up to 10.
userMessageInputs 仅支持 latest 或 recent|userMessageInputs only supports latest or recent.
当前上下文不支持挂载对话消息原文|Raw conversation message mounting is unavailable in this context.
当前会话没有可挂载的用户消息原文|No raw user message text is available to mount in this conversation.
图片素材服务未配置|The image service is not configured.
处理结果上传失败，请核对附件记录后再重试|Output upload failed. Check the attachments before retrying.
读取原图失败，请稍后重试|Could not load the original image. Try again later.
找不到当前用户的图片素材|Image unavailable for the current account.
图片格式不支持或内容为空|Unsupported or empty image.
单文件最多 20 MiB，合计最多 25 MiB，请分批处理|Split the inputs into batches of 25 MiB or less, with at most 20 MiB per file.
沙箱请求超过75秒，尚未上传文件。请拆成更小批次，每批处理1至3张，不要重复打包原图、ZIP和整套网页。|The sandbox request exceeded 75 seconds before upload. Use batches of 1–3 images and avoid duplicate outputs.
请仅提供 assetIds 或 items|Use either assetIds or items, not both.
请提供1至40幅图的完整页码和真实素材编号|Provide positions and valid image IDs for 1–40 images.
图片页码重复、越界或来源不唯一|Check for duplicate or invalid page numbers and use one source per page.
附件读取失败|Failed to read attachment
附件大小超限|Attachment size limit exceeded
存储服务尚未配置|Storage service is not configured
存储操作失败，请检查配置和文件规则|Storage operation failed. Check configuration and file rules
存储响应为空|Storage response is empty
存储响应过大|Storage response is too large
附件记录保存失败|Failed to save attachment metadata
文档参数无效|Invalid document parameters
转换参数无效|Invalid conversion parameters
任务已停止|The task has been stopped
文档转换服务尚未配置|The document conversion service is not configured
文档转换暂不可用，请稍后重试|Document conversion is temporarily unavailable. Please retry later
该文档无法转换，请下载原文件查看|This document cannot be converted. Download the original file to view it
文档预览文件过大|The document preview is too large
文档转换结果无效|The document conversion result is invalid
请使用图片预览|Use the image preview for this attachment
附件大小无效|Invalid attachment size
附件内容不完整|The attachment content is incomplete
仅支持只读查询|Only read-only queries are supported
诊断查询参数无效|Invalid diagnostic query parameters
对话不存在|Conversation not found
对话诊断暂不可用|Conversation diagnostics are temporarily unavailable
对话列表查询参数无效|Invalid conversation list query parameters
对话列表暂不可用|The conversation list is temporarily unavailable
小程序页面路径不合法|Invalid mini program page path
体验版小程序码自动生成失败，请确认已在管理端配置微信小程序 AppSecret|Failed to generate the trial mini program code. Configure the WeChat mini program AppSecret in admin settings
核心微信凭据服务尚未配置|The Core WeChat credential service is not configured
核心微信凭据服务地址不合法|Invalid Core WeChat credential service URL
调用微信体验版二维码生成服务失败，请稍后重试|Failed to call the WeChat trial QR code service. Please try again later
体验版小程序码自动生成服务未配置|The trial mini program code generation service is not configured
该服务当前处于维护模式，请稍后再试|This service is currently under maintenance. Please try again later
目标服务不存在|Target service does not exist
上游服务地址必须使用无凭据的 HTTPS 协议|The upstream service URL must use HTTPS without credentials
集群配置中心暂不可用|The cluster configuration service is temporarily unavailable
未知的功能标识|Unknown feature identifier
可用积分不足，未执行扣除|Insufficient available points. No points were deducted
图片输出格式不支持|Unsupported image output format
无法连接 GitHub Actions，请稍后重试|Unable to connect to GitHub Actions. Please try again later
GitHub Token 无效或缺少 Actions 触发权限|Invalid GitHub token or missing Actions workflow dispatch permission
GitHub 仓库、工作流文件或分支不存在|The GitHub repository, workflow file or branch was not found
触发 GitHub Actions 失败，请稍后重试|Failed to trigger GitHub Actions. Please try again later
二维码图片格式无效或体积过大|Invalid QR code image format or file size exceeds limit
小程序发布凭据加密密钥未正确配置|Mini program release credential encryption key is not configured
小程序发布凭据无法读取，请重新保存密钥|Unable to read mini program release credentials. Save the keys again
小程序发布配置参数不合法|Invalid mini program release settings
回调 API 地址必须是有效的 HTTPS 地址|The callback API base URL must be a valid HTTPS URL
小程序上传私钥格式不正确|Invalid WeChat mini program upload private key format
GitHub Token 格式不正确|Invalid GitHub token format
小程序发布操作类型不合法|Invalid mini program release action
请先配置并保存微信小程序上传私钥|Configure and save the WeChat mini program upload private key first
请先配置并保存 GitHub Token|Configure and save the GitHub token first
请先配置有效的回调 API 地址|Configure a valid callback API base URL first
构建分支名称不合法|Invalid build branch name
CI 机器人编号须为 1 到 30|CI robot number must be between 1 and 30
上传体验版需要有效版本号，例如 1.0.1|Uploading a trial build requires a valid version such as 1.0.1
发布任务令牌无效或已过期|The release job token is invalid or expired
发布任务令牌无效、已使用或已过期|The release job token is invalid, already used or expired
微信小程序上传私钥未配置|The WeChat mini program upload private key is not configured
发布任务结果状态不合法|Invalid release job completion status
发布任务令牌无效或任务已结束|The release job token is invalid or the job has already finished
请求体必须是 JSON 对象|The request body must be a JSON object
小程序发布服务暂不可用|The mini program release service is temporarily unavailable
小程序发布管理暂不可用，请检查数据库迁移|Mini program release management is unavailable. Check database migrations
图片画幅比例不支持|Unsupported image aspect ratio
本批图片均未能生成，请检查模型配置后重试|None of the images in this batch could be generated. Check the model configuration and try again
模型响应超时，请稍后重试|The model response timed out. Please try again later
指定的图片模型无效|Invalid requested image model
指定的模型未配置当前图片生成能力|The requested model is not configured for this image capability
GIF 生成模型尚未配置，请在功能模型配置中启用 GIF 生成|GIF generation is not configured. Enable it in Feature Model Configs
GIF 帧数须为 2 到 16，帧间隔须为 20 到 2000 毫秒，且仅用于 GIF 输出|GIF requires 2 to 16 frames and a frame delay of 20 to 2000 ms. These controls only apply to GIF output
GIF 帧数须为 2 到 16，帧间隔须为 20 到 2000 毫秒|GIF requires 2 to 16 frames and a frame delay of 20 to 2000 ms
GIF 生成功能只支持 IMAGES_GENERATIONS 接口风格|GIF generation only supports the IMAGES_GENERATIONS API style
动画参数仅用于 GIF 输出|Animation controls only apply to GIF output
PPT 素材下载失败，请选择其他来源|Could not download the image. Choose another source.
PPT 素材文件过大|The source image is too large.
PPT 素材重定向无效|Invalid image redirect.
PPT 素材不是受支持的图片|Unsupported source image format.
PPT 素材转换失败|Could not prepare the source image. Try another image.
PPT 进度文案无效|Invalid presentation progress message.
图片搜索服务尚未配置|Image search is not configured.
本轮图片搜索预算已用完|The image search budget for this turn is exhausted.
请使用本轮图片搜索返回的素材标识|Use an image candidate returned by search in this turn.
PPT 渲染服务尚未配置|The presentation renderer is not configured
PPT 图片存储地址无效|Invalid presentation image storage URL
PPT 图片格式不支持，请使用 PNG、JPEG、WebP、GIF 或页面 SVG 元素|Unsupported presentation image format. Use PNG, JPEG, WebP, GIF or a slide SVG element
PPT 图片超过安全大小限制|Presentation images exceed the safe size limit
PPT 页面元素格式无效，请检查坐标、颜色和素材引用|Invalid slide element. Check coordinates, colors and image references
PPT 内容超过安全大小限制|The presentation exceeds the safe size limit
PPT 修改内容过大|The slide revision is too large
PPT 参数无效|Invalid presentation parameters
PPT 请求格式无效|Invalid presentation request format
PPT 服务暂不可用|The presentation service is temporarily unavailable
当前 PPT 仅生成 JSON 与 PPTX 文件，未生成 PNG 预览|This presentation delivers JSON scenes and PPTX without PNG previews
身份无效|Invalid identity
PPT 标识无效|Invalid presentation ID
PPT 渲染或质量检查失败，请精简文字后重试|Presentation rendering or validation failed. Shorten the slide text and retry
PPT_RENDER_FAILED: 渲染器未能生成可用的演示文稿结果|PPT_RENDER_FAILED: The renderer could not produce a usable presentation result
PPT 页面要点格式无效|Invalid presentation bullet format
PPT 来源格式无效|Invalid presentation source format
PPT 内容模块格式无效|Invalid presentation block format
图表数据格式无效|Invalid chart data format
PPT 不存在|Presentation not found
PPT 操作缺少请求标识|A request ID is required for this presentation action
请求标识已被其他操作使用|This request ID was used for another action
PPT 版本已更新，请刷新后操作|The presentation version has changed. Refresh before continuing
PPT 版本已更新|The presentation version has changed
PPT 版本未完成|This presentation version is not ready yet
PPT 版本已更新或审稿图不完整|The presentation version has changed or some review images are missing
PPT 审稿暂不可用|Presentation review is temporarily unavailable
PPT 审稿参数无效|Invalid presentation review parameters
PPT 审稿图不完整|Some presentation review images are missing
PPT 审稿图格式无效|Invalid presentation review image format
PPT 审稿图生成失败|Could not generate the presentation review images
图表表达方式无效，请使用 line、columns、dot、bars、partition 或 auto|Invalid chart type. Choose line, columns, dot, bars, partition or auto
分区图需要完整互斥的分项，百分比之和应为 100%。可改用 bars 或 dot 保留原值|A partition chart requires mutually exclusive parts of a whole. Percentages must total 100%. Use bars or dot to retain the original values
时间点乱序、重复或间距不等，请用 columns 比较或用 canvas 按实际时间间距排点|The timestamps are out of order, duplicated or unevenly spaced. Use columns for comparison or canvas to plot the actual intervals
chart.emphasis 请使用图表中唯一且完全匹配的 label，不强调时传空数组|Use exact, unique chart labels in chart.emphasis. Pass an empty array to highlight nothing
指定 chart.display 或 chart.emphasis 请使用 layout=directed，已排版的 canvas 直接编辑元素|Use layout=directed for chart.display or chart.emphasis. Edit the elements of an existing canvas directly
分区图需要 2 至 4 个完整分项，每项至少占 6%。请缩短标签或改用 canvas 自行排版|A partition chart needs 2 to 4 parts of a whole, each at least 6%. Shorten the labels or use canvas
所选图表在本页无法完整显示，请缩短标题、标签和单位，或改用 canvas 自行排版|The chart does not fit on this slide. Shorten the title, labels and units or use canvas
只有失败或取消的 PPT 可以重试|Only failed or cancelled presentations can be retried
此版本重试次数已达上限，请修改页面后生成新版本|This version has reached its retry limit. Revise a page to create a new version
请等待当前 PPT 完成或取消后修改|Wait for generation to finish or cancel it before editing
此 PPT 已达到 20 个版本，请新建演示文稿|This presentation has reached 20 versions. Create a new presentation
PPT 页码无效|Invalid slide index
PPT 操作不存在|Presentation action not found
PPT 版本无效|Invalid presentation version
PPT 版本不存在|Presentation version not found
PPT 参数必须是对象|Presentation parameters must be an object
PPT 文字为空、过长或格式无效|Presentation text is empty, too long or invalid
PPT 页面布局无效|Invalid slide layout
lesson 版式需要 2 至 4 个 blocks，使用整套配色。自定义背景、图表或图示请用 canvas。|Lesson layouts require two to four blocks and use the deck palette. Use canvas for custom backgrounds, charts or diagrams.
briefing 版式需要 2 至 4 个 blocks 与 1 至 3 个 stats|Briefing layout requires two to four blocks and one to three stats
briefing 版式使用 blocks 和 stats，不接受 bullets 或 table|Briefing layout uses blocks and stats and does not accept bullets or table
scorecard 版式需要 2 至 4 个 stats 与 2 至 4 个 blocks|Scorecard layout requires two to four stats and two to four blocks
scorecard 版式使用 stats 和 blocks，不接受 bullets 或 table|Scorecard layout uses stats and blocks and does not accept bullets or table
rail 版式需要 table（2 至 4 列、1 至 6 行）与 1 至 3 个 stats|Rail layout requires a table (two to four columns, one to six rows) and one to three stats
rail 版式使用 table 和 stats，不接受 blocks 或 bullets|Rail layout uses table and stats and does not accept blocks or bullets
flow 版式需要 3 至 4 个 blocks 与 2 至 3 条 bullets|Flow layout requires three to four blocks and two to three bullets
flow 版式使用 blocks 和 bullets，不接受 stats 或 table|Flow layout uses blocks and bullets and does not accept stats or table
architecture 版式需要 3 至 5 个 blocks|Architecture layout requires three to five blocks
architecture 版式使用 blocks，不接受 bullets、stats 或 table|Architecture layout uses blocks and does not accept bullets, stats or table
模型思考档位无效或重复|Invalid or duplicate reasoning effort levels
PPT 页面内容超过布局容量|The slide content exceeds the layout capacity
请将页面标题改写为70字内的清晰结论|Rewrite the slide title as a clear conclusion within 70 characters
PPT 最多四个内容模块|A slide supports up to four content blocks
模块版式需要2至4个模块，对比版式恰好2个；请勿同时传要点|Structured layouts need 2 to 4 blocks; comparison needs exactly 2. Do not also supply bullets
此版式不支持内容模块|This layout does not support content blocks
图表需要2至5组真实数据|Charts need 2 to 5 supported data points
图表数据必须是有效非负数|Chart values must be valid non-negative numbers
图表页必须提供数据，解释放副标题、结论或备注|Chart slides require data. Put explanations in the subtitle, takeaway or notes
PPT 单页内容过多，请重新组织大纲|The slide has too much content. Reorganize the outline
PPT 单页内容无法在页面与备注中完整保留，请拆分内容|The slide and its notes cannot retain all content. Split the content into smaller sections
PPT 来源最多四条|Each slide supports up to four sources
PPT 来源链接无效|Invalid presentation source URL
PPT 需要 1 到 20 页|A presentation must contain 1 to 20 slides
PPT 主题或页数无效|Invalid presentation theme or slide count
标题过长，请缩短标题或使用 canvas 布局|Shorten the title or use the canvas layout
PPT 语言或主题无效|Invalid presentation language or theme
PPT 内容过大，请精简页面|The presentation is too large. Shorten the slides
邮件服务返回的结果与本次请求不匹配|The mail service returned a result for a different request
即时邮件请求缺少幂等标识|An idempotency key is required for immediate email
邮件缺少收件邮箱、主题或正文|The recipient email, subject and body are required
即时邮件参数无效|Invalid immediate email parameters
即时邮件包含不支持的参数|The immediate email request contains unsupported fields
即时邮件需要幂等请求标识|An idempotency key is required for immediate email
邮件内容类型无效|Invalid email content type
幂等请求标识已绑定另一封邮件|The idempotency key is already bound to another email
即时邮件不能暂停或恢复重发；请先核实收件情况|Immediate email cannot be paused or resent. Please check whether it was received first
搜索配置服务暂不可用|Search settings are temporarily unavailable
搜索服务返回了无效结果|The search service returned an invalid result
无法读取此网页，可能需要登录或网站限制了访问|Unable to read this page. Sign-in may be required or access may be restricted
网页资料过大，请缩小查询范围|The page is too large. Narrow your query
联网资料服务超时，请稍后重试|The web research service timed out. Please try again later
联网资料服务暂时不可用|The web research service is temporarily unavailable
请输入公开的 HTTP 或 HTTPS 网页地址|Enter a public HTTP or HTTPS page URL
网页地址格式不正确|Invalid page URL
仅支持公开网站，不能读取本机、内网、IP 地址或带凭据的网址|Only public websites are supported. Local, private-network, IP-address and credential-bearing URLs are not allowed
搜索关键词需要 1 至 500 个字符|Search queries must contain 1 to 500 characters
搜索结果数量需为 1 至 8|The search result count must be between 1 and 8
搜索时间范围不合法|Invalid search time range
最多指定 5 个网站域名|Specify at most 5 website domains
请提供不带路径的网站域名|Provide website domains without paths
本轮搜索次数已用完，请基于已有资料回答并说明未确认事项|The search limit for this turn has been reached. Answer from the available sources and note any uncertainty
正文长度需为 1000 至 12000 个字符|The page content limit must be between 1000 and 12000 characters
本轮网页读取预算已用完，请基于已有资料回答|The page-reading budget for this turn has been reached. Answer from the available sources
网页没有可读取的正文|This page has no readable content
搜索配置格式不正确|Invalid search settings format
搜索配置参数不合法|Invalid search settings parameters
API Key 格式不正确|Invalid API key format
不能同时更新和清除 API Key|The API key cannot be updated and cleared in the same request
启用联网搜索前请先配置 API Key|Configure an API key before enabling web search
启用联网搜索前请先添加并启用至少一个 API Key|Add and enable at least one API key before enabling web search
自动切换阈值需为 10 至 100 之间的整数百分比|Failover threshold must be an integer percentage between 10 and 100
密钥池存储尚未就绪|The search key pool storage is not ready
密钥池控制台授权存储尚未就绪|The console authorization storage for the search key pool is not ready
无法识别有效的 Tavily appSession 凭据，请重新一键授权或粘贴完整 cURL|Could not recognize a valid Tavily appSession credential. Re-authorize in one click or paste the full cURL command
授权参数格式不正确|The authorization payload format is invalid
授权参数不合法|The authorization parameters are invalid
请先在浏览器登录 Tavily 后一键授权，或粘贴包含 appSession 的 cURL|Sign in to Tavily in your browser first, or paste a cURL command containing appSession
当前搜索服务适配器不支持控制台用量同步|The current search provider adapter does not support console usage syncing
数据库尚未执行 0019 控制台会话迁移，请先执行 D1 迁移后重试|Database migration 0019 for console sessions has not been applied yet. Run the D1 migration and retry
密钥参数格式不正确|Invalid search key payload format
密钥参数不合法|Invalid search key parameters
密钥名称需为 1 至 60 个字符|Key name must be between 1 and 60 characters
最多可配置 20 个搜索密钥|Up to 20 search API keys can be configured
密钥标识不合法|Invalid search key identifier
指定的搜索密钥不存在|The specified search API key was not found
密钥优先级需为 0 至 999 的整数|Key priority must be an integer between 0 and 999
请先保存并启用联网搜索配置|Save and enable web search settings first
搜索服务连接失败，请检查 API Key、账户额度或稍后重试|Unable to connect to the search service. Check the API key and account balance, or try again later
搜索凭据加密密钥未正确配置|The search credential encryption key is not configured correctly
搜索凭据无法读取，请重新保存 API Key|Unable to read search credentials. Save the API key again
支付二维码已过期，或小程序与网页账号不一致|The payment QR code has expired, or the mini program and web accounts do not match
文档服务尚未配置|The document service is not configured
emit_artifact 的文档路径过长|The document artifact path is too long
emit_artifact 文档内容不能超过 200000 字符|Document artifact content must not exceed 200000 characters
emit_artifact 文档路径规范化后重复|Document artifact paths must be unique after normalization
文档内容不能为空|Document content must not be empty
文档内容不能超过200000字符，请拆分导出|Document content must not exceed 200000 characters. Split it into separate exports
文档嵌套层级过深|The document nesting depth is too large
文档超过250页，请拆分导出|The document exceeds 250 pages. Split it into separate exports
PDF表格最多支持12列，请拆分表格|PDF tables support up to 12 columns. Split the table
PDF表头过长，请缩短表头|The PDF table header is too long. Shorten the header
当前会话正在执行或等待审批，请先完成当前操作|This conversation is running or awaiting approval. Complete the current action first
博客草稿需要标题和正文；当前只有文件名，无法保存草稿|A blog draft requires a title and body. A filename alone cannot be saved as a draft
博客草稿需要真实的标题和正文；不能只使用文件名或占位提示|A blog draft requires a real title and body, rather than a filename or placeholder
博客生成工具尚未注册|The blog generation tool is not registered
文章同步审批工具尚未注册|The article synchronization approval tool is not registered
文件产物工具尚未注册|The file artifact tool is not registered
模型请求了当前会话不可用的工具|The model requested a tool that is unavailable in this conversation
此工具调用需要用户审批|This tool call requires user approval
工具调用批次不能为空|The tool call batch must not be empty
包含需要审批的工具调用，批次未执行|The batch contains tool calls requiring approval and was not executed
工具参数必须是 JSON 对象|Tool arguments must be a JSON object
工具返回了无效结果|The tool returned an invalid result
退款请求无效|Invalid refund request
退款积分处理暂不可用|Refund point processing is temporarily unavailable
退款服务暂不可用|The refund service is temporarily unavailable
退款金额无效|Invalid refund amount
订单退款服务暂不可用|The order refund service is temporarily unavailable
退款积分服务暂不可用|The refund points service is temporarily unavailable
退款积分数据无效|Invalid refund point data
退款积分数据不一致|Refund point data is inconsistent
退款积分服务未就绪|The refund points service is not ready
订单列表暂不可用|The order list is temporarily unavailable
可退金额已变化，请重新确认|The refundable amount has changed. Please confirm again
退款创建失败|Unable to create the refund request
没有可退款积分或订单需人工处理|No refundable points remain, or the order requires manual review
退款积分恢复中|Refund points are being restored
退款条件已变化，请联系支持|Refund conditions have changed. Please contact support
退款权益处理稍后重试|Refund benefits are being reconciled. Please retry later
退款通知与订单不一致|The refund notification does not match the order
外部部分退款需人工核对|An external partial refund requires manual reconciliation
外部退款结果核对中|The external refund result is being verified
外部退款需核对权益|Benefits for the external refund require reconciliation
外部退款权益核对中|Benefits for the external refund are being verified
退款结果核对中|The refund result is being verified
请向 Apple 申请退款|Please request a refund from Apple
支付已超过7天，不支持申请退款|More than 7 days have passed since payment. Refund requests are unavailable
订单暂不支持自助退款，请查看订单说明|Self-service refunds are unavailable for this order. See the order details

定位授权结果格式不正确|Invalid location authorization result format
天气查询服务尚未配置|The weather query service is not configured
天气查询参数格式不正确|Invalid weather query parameters
天气查询时区无效|Invalid weather query time zone
请提供城市名称或完整经纬度，不要混用|Provide either a city name or complete coordinates without mixing them
当前会话已变化，无法创建定位授权请求|The conversation has changed. Unable to create a location authorization request
天气数据服务暂时无法连接，请稍后重试|Unable to connect to the weather data service. Please try again later
天气数据服务暂时不可用|The weather data service is temporarily unavailable
天气数据服务返回内容过大|The weather data service response exceeds the size limit
天气数据服务返回了无效数据|The weather data service returned invalid data
请提供一个城市名称|Please provide a city name
地点查询没有返回有效坐标|The location query returned no valid coordinates
天气查询坐标无效|Invalid weather query coordinates
天气数据暂缺|Weather data is currently unavailable
该日期暂时没有可用的天气预报|No weather forecast is currently available for this date
天气服务标识尚未配置，请设置可联系的产品网址或邮箱|The weather service identity is not configured. Set a contactable product URL or email address
天气地点服务尚未初始化|The weather location service has not been initialized
天气地点服务当前请求较多，请稍后重试|The weather location service is busy. Please try again later
天气服务地址配置无效|Invalid weather service URL configuration
文章生成模式无效|Invalid article generation mode
博客模型响应超时，请稍后重试|The blog model response timed out. Please try again later
系列发文计划查询失败|Unable to load series publishing plans
系列发文计划响应无效|Invalid series publishing plan response
系列计划 ID 无效|Invalid series plan ID
计划操作参数无效|Invalid plan operation parameters
编辑计划时至少提供一个新值|Provide at least one new value when editing a plan
邮件提醒操作参数无效|Invalid email reminder operation parameters
内容服务返回了无效响应|The content service returned an invalid response
内容服务请求失败|The content service request failed
模型服务配置暂不可用|The model service configuration is temporarily unavailable
智能体事件保存失败|Unable to save the Agent event
本轮对话已结束或被替代|This conversation turn has ended or has been replaced
MCP 端点地址不是有效 URL|The MCP endpoint is not a valid URL
MCP 端点必须是无内嵌凭据的 HTTPS URL|The MCP endpoint must use HTTPS without embedded credentials
MCP 端点主机名无效或指向本地地址|The MCP endpoint hostname is invalid or points to a local address
MCP 端点不能指向非公网 IP|The MCP endpoint must not point to a private IP address
MCP 端点暂不接受 IPv6 字面地址|IPv6 literal addresses are not supported for MCP endpoints
无法验证 MCP 端点是否为公网地址|Unable to verify that the MCP endpoint is public
MCP 端点解析到非公网地址，已拒绝|The MCP endpoint resolves to a private address and was rejected
MCP 端点没有可用的公网 DNS 地址|The MCP endpoint has no usable public DNS address
MCP 服务返回了空响应|The MCP service returned an empty response
MCP 服务响应超过大小上限|The MCP response exceeds the size limit
MCP 服务响应格式不正确|Invalid MCP response format
远端 MCP 工具执行失败|The remote MCP tool failed
MCP 初始化握手失败|The MCP initialization handshake failed
MCP 响应 ID 不匹配|The MCP response ID does not match
MCP 远端返回了协议错误|The remote MCP service returned a protocol error
无法连接 MCP 服务器|Unable to connect to the MCP server
MCP 服务器重定向已拒绝|The MCP server redirect was rejected
用户身份无效|Invalid user identity
暂不支持该附件格式|This attachment format is not supported
每条消息最多支持5个附件|Each message supports up to 5 attachments
附件不存在或不属于当前用户|The attachment does not exist or does not belong to you
内容操作工具不存在|The content operation tool does not exist
此内容操作需要用户审批|This content operation requires your approval
计划请求缺少幂等标识|The plan request requires an idempotency key
邮件提醒请求缺少幂等标识|The email reminder request requires an idempotency key
内容查询工具不存在|The content query tool does not exist
内容查询服务暂不可用|The content query service is temporarily unavailable
内容操作参数包含不支持的字段|The content operation parameters contain unsupported fields
文章主题不能为空且不能超过 120 个字符|The article topic is required and must not exceed 120 characters
定时邮件提醒缺少收件邮箱、主题或正文|The scheduled email reminder requires a recipient, subject and body
系列草案需要主题和 1-30 天；开始日期应为 YYYY-MM-DD|A series draft requires a topic and 1–30 days; use YYYY-MM-DD for the start date
每日主题需要是 1-30 个非空主题|Provide 1–30 nonempty daily topics
图片生成参数无效|Invalid image generation parameters
图片生成工具缺少有效参数 prompt|The image generation tool requires a valid prompt
图片生成模型配置暂不可用|The image generation model configuration is temporarily unavailable
图片生成模型尚未配置|The image generation model is not configured
图片任务启动失败|The image generation task could not be started
图片生成已停止。|Image generation has stopped.
图片生成任务已中断，请重试。|Image generation was interrupted. Please try again.
图片生成任务已中断或超时，请重试。|Image generation was interrupted or timed out. Please try again.
图片生成失败，请重试。|Image generation failed. Please try again.
图片生成模型调用失败，请检查图片模型接口配置或供应商状态|Image generation failed. Check the model API configuration or provider status
图片已经生成，但保存到素材库失败|The image was generated but could not be saved to the media library
图片幂等键冲突|Image idempotency key conflict
图片已经保存到素材库，但积分扣费记录失败|The image was saved, but its points charge could not be recorded
图片素材 ID 无效|Invalid image asset ID
找不到属于当前用户的图片素材|No image asset belonging to you was found
参考图参数无效，请提供 1 到 4 个有效的素材编号|Invalid reference images. Provide 1 to 4 valid media asset IDs
编辑参考图最多提供 3 个额外素材编号|Image editing accepts at most 3 additional reference asset IDs
GIF 输出暂不支持参考图垫图|GIF generation does not support reference images
读取参考图失败|The reference image could not be read
找不到属于当前用户的参考图素材|No reference image asset belonging to you was found
参考图总大小超过 24MB，请减少参考图数量|Total reference image size exceeds 24MB. Reduce the number of reference images
当前图片模型不支持参考图生成|The configured image model does not support reference images
编辑请求无效|Invalid edit request
沙箱输出过大，请分批导出，每个文件不超过20 MiB。|Export in batches of files up to 20 MiB each.
沙箱传输长时间无进度或达到总时限，尚未上传文件。请拆成每批1至3张处理。|Sandbox transfer stalled or exceeded its time limit. No files uploaded. Try batches of 1–3 images.
会话已更新，请刷新后重新编辑|This conversation has changed. Refresh before editing again.
价格不可用或已变化，请刷新核对|Rates unavailable or changed. Refresh before confirming.
同步请求无效|Invalid synchronization request
图片编辑参数无效|Invalid image edit parameters
图片编辑工具缺少有效参数 prompt|The image edit tool requires a valid prompt
读取待修改的图片失败|The source image could not be read
找不到要修改的图片|No image to edit was found
待修改的图片超过 20MB|The source image exceeds 20MB
图片编辑模型尚未配置|The image edit model is not configured
图片编辑功能只支持 IMAGES_GENERATIONS 接口风格|Image editing only supports the IMAGES_GENERATIONS API style
指定的模型未配置图片编辑能力|The requested model is not configured for image editing
图片编辑模型调用失败，请检查图片模型接口配置或供应商状态|Image editing failed. Check the model API configuration or provider status
图片编辑服务尚未配置|The image edit service is not configured
当前会话没有可修改的用户图片，请先上传原图|This conversation has no uploaded image to edit. Upload the original image first
当前会话没有可修改的已生成图片|This conversation has no generated image to edit
image_edit 缺少有效的 asset_id|The image_edit tool requires a valid asset_id
image_edit 的 image_source 参数无效|Invalid image_source parameter for image_edit
请同时提供待修改图片和掩膜|Provide both the source image and its mask
图片编辑失败，请重试。|Image editing failed. Please try again.
MCP 端点地址格式不正确|Invalid MCP endpoint URL format
MCP 端点必须是无内嵌凭据的公网 HTTPS URL|The MCP endpoint must be a public HTTPS URL without embedded credentials
MCP 端点必须使用公网 DNS 主机名|The MCP endpoint must use a public DNS hostname
请求头必须是对象|Headers must be an object
请求头最多包含 20 项|Headers must not contain more than 20 entries
请求头名称或值格式不正确|Invalid header name or value
MCP 服务器参数格式不正确|Invalid MCP server parameters
serverKey 必须为 2-20 位小写字母、数字或短横线|serverKey must contain 2–20 lowercase letters, numbers or hyphens
服务器名称不能为空且最多 120 个字符|The server name is required and must not exceed 120 characters
enabled 必须是布尔值|enabled must be a boolean
MCP 服务器参数包含未知字段|The MCP server parameters contain unknown fields
服务器标识不可修改，请新建一台服务器|The server key cannot be changed. Create a new server instead
MCP 服务器不存在|The MCP server does not exist
MCP 服务器不存在或已停用|The MCP server does not exist or is disabled
MCP 工具目录已变化，请重新发起|The MCP tool catalog has changed. Please start again
MCP 客户端功能未开启|The MCP client feature is disabled
MCP 凭据加密密钥尚未配置|The MCP credential encryption key is not configured
MCP 凭据加密密钥必须是 Base64 编码的 32 字节密钥|The MCP credential encryption key must be a Base64-encoded 32-byte key
MCP 凭据加密密钥格式不正确|Invalid MCP credential encryption key format
MCP 凭据密文格式不正确|Invalid encrypted MCP credential format
无法解密 MCP 服务器凭据|Unable to decrypt the MCP server credentials
记忆需要 memoryKey|Memory requires memoryKey
记忆需要 content|Memory requires content
长期记忆保存失败|Unable to save long-term memory
删除记忆需要 memoryKey|Deleting memory requires memoryKey
记忆操作格式不正确|Invalid memory operation format
记忆类型格式不正确|Invalid memory category format
记忆标签格式不正确|Invalid memory tags format
记忆标识格式不正确|Invalid memory key format
记忆不存在或已删除|Memory does not exist or has already been deleted
出于安全考虑，不能将密钥、口令或敏感证件信息写入长期记忆|For security reasons, keys, passwords, and sensitive ID numbers cannot be saved in long-term memory
计划触发时间格式无效，应为 HH:MM（00:00–23:59）|Invalid schedule trigger time format. Use HH:MM (00:00–23:59)
计划触发时间列表无效，最多 5 个 HH:MM 时间点|Invalid schedule trigger time list. Up to 5 HH:MM times are allowed
邮件提醒发送频率无效|Invalid email reminder frequency
邮件提醒发送时间格式无效，应为 HH:MM|Invalid email reminder send time format. Use HH:MM
系列发文草案不存在|The article series draft does not exist
计划步骤格式不正确|Invalid plan step format
计划最多包含 20 个步骤|A plan supports up to 20 steps
计划步骤需要有效标题、状态和备注|Plan steps require a valid title, status and notes
同一计划中只能有一个进行中的步骤|A plan can only have one step in progress
放弃的步骤必须说明原因|Provide a reason for abandoning a step
当前会话已变化，无法更新计划|The conversation has changed. The plan cannot be updated
创建知识需要有效的标题、正文和知识类型|Creating knowledge requires a valid title, content and knowledge type
知识材料 ID 格式不正确|Invalid knowledge material ID format
这条知识没有可用于出题的正文|This knowledge item has no content for generating questions
测验评分结果格式不正确|Invalid quiz grading result format
每道测验题都需要有效的题目、作答、评语和 0 到 1 之间的得分|Each quiz question requires a prompt, answer, comment and score between 0 and 1
测验总评过长|The quiz summary is too long
模型服务繁忙，请稍后重试|The model service is busy. Please try again later
模型服务凭据无效，请联系管理员|Invalid model service credentials. Please contact an administrator
本次参考图分析未完成，请稍后重试，或上传裁剪后的单张主体图。|Reference image analysis did not finish. Please retry later or upload a single cropped view of the subject.
模型服务暂时不可用，请稍后重试|The model service is temporarily unavailable. Please try again later
模型返回的工具参数过长|The model returned tool arguments that are too long
emit_quiz 需要非空的 questions 数组|emit_quiz requires a nonempty questions array
emit_quiz 的每道题都需要 prompt|Each emit_quiz question requires a prompt
emit_artifact 需要非空的 files 数组|emit_artifact requires a nonempty files array
emit_artifact 的每个文件都需要 path 和非空 content|Each emit_artifact file requires a path and nonempty content
当前会话正在执行，请稍后重试|This conversation is running. Please try again later
附件服务尚未配置|The attachment service is not configured
智能体模型尚未配置，请在管理后台配置 Agent 模型|The Agent model is not configured. Configure it in the admin console
智能体模型尚未配置|The Agent model is not configured
上下文超过模型容量，请缩小问题范围或减少附件|The context exceeds the model capacity. Narrow your request or remove attachments
模型返回内容过长，请缩小问题范围|The model response is too long. Please narrow your question
当前一次仅支持一个已注册工具调用|Only one registered tool call is supported at a time
模型返回的工具参数格式不正确|The model returned invalid tool arguments
内容查询服务尚未配置|The content query service is not configured
内容操作服务尚未配置|The content operation service is not configured
内容操作审批服务尚未配置|The content approval service is not configured
任务计划服务尚未配置|The task planning service is not configured
图片生成服务尚未配置|The image generation service is not configured
图片素材服务尚未配置|The image asset service is not configured
当前会话没有可重新发送的用户图片|This conversation has no user image to resend
image_resend 的 source 参数无效|Invalid source parameter for image_resend
远端 MCP 审批服务尚未配置|The remote MCP approval service is not configured
远端 MCP 工具不存在或当前用户无权使用|The remote MCP tool does not exist or you do not have access
文章同步审批服务尚未配置|The article synchronization approval service is not configured
长期记忆服务尚未配置|The long-term memory service is not configured
个人知识服务尚未配置|The personal knowledge service is not configured
测验题目生成失败，请稍后重试|Unable to generate quiz questions. Please try again later
博客生成助手尚未配置|The blog generation assistant is not configured
博客生成工具缺少有效参数 input|The blog generation tool requires a valid input parameter
模型请求了未注册的工具|The model requested an unregistered tool
模型没有返回可显示的内容，请稍后重试|The model returned no displayable content. Please try again later
子任务参数格式不正确|Invalid subtask parameters
子任务目标不能为空|A subtask goal is required
个人知识查询尚未配置|Personal knowledge queries are not configured
长期记忆查询尚未配置|Long-term memory queries are not configured
内容查询尚未配置|Content queries are not configured
Skill包含未注册工具|The skill contains an unregistered tool
Skill创建失败|Unable to create the skill
Skill 标识格式不正确|Invalid skill identifier format
Skill 名称不能为空且不能超过 120 个字符|The skill name is required and must not exceed 120 characters
Skill 描述不能为空且不能超过 500 个字符|The skill description is required and must not exceed 500 characters
Skill 说明不能为空且不能超过 12000 个字符|The skill instructions are required and must not exceed 12,000 characters
当前会话已变化，无法创建工具审批|The conversation has changed. Tool approval cannot be created
远端 MCP 工具尚未配置|The remote MCP tool is not configured
远端 MCP 工具参数必须是对象|Remote MCP tool arguments must be an object
远端 MCP 工具参数过长|The remote MCP tool arguments are too long
内容操作参数过长|The content operation parameters are too long
审批请求不存在|The approval request does not exist
审批请求或关联的执行状态已变化|The approval request or its execution state has changed
内容操作审批参数损坏|The content approval parameters are corrupted
远端 MCP 审批参数损坏|The remote MCP approval parameters are corrupted
文章同步参数格式不正确|Invalid article synchronization parameters
文章同步仅支持有效文章 ID 和 CSDN/掘金平台|Article synchronization requires a valid article ID and CSDN or Juejin
请求 JSON 无效|Invalid request JSON
预览服务配置无效|Invalid preview service configuration
预览页面地址配置无效|Invalid preview page URL configuration
请求内容无效|Invalid request content
HTML 代码不能为空|HTML code is required
HTML 代码超过大小限制|The HTML code exceeds the size limit
预览暂不可用，请稍后重试|The preview is temporarily unavailable. Please try again later
分页无效|Invalid page
项目名称无效|Invalid project name
项目创建失败|Could not create the project
项目编号无效|Invalid project ID
项目不存在|Project not found
文档路径无效|Invalid document path
文档版本号无效|Invalid document version
文档内容不能为空或超过 8000 个字符|Document content is required and must not exceed 8,000 characters
文档状态无效|Invalid document state
请求标识无效|Invalid request identifier
未找到该项目文档|Project document not found
文档已锁定，请先解除锁定后再编辑|Document is locked. Unlock it before editing
文档版本已变化，请刷新后重试|Document version has changed. Refresh and try again
项目参数无效|Invalid project parameters
项目不存在或会话已变化|The project is unavailable or the conversation has changed
移动参数无效|Invalid conversation move
会话正在运行、归属已变化或项目不可用|The conversation is busy, its membership changed, or the project is unavailable
预览会话 ID 无效|Invalid preview session ID
预览已过期或不存在|The preview has expired or does not exist
预览内容校验失败|Preview content verification failed
文章请求载荷过大|The article request body is too large
请求体不能为空|A request body is required
文章请求格式不正确|Invalid article request format
站外同步请求载荷过大|The external synchronization request body is too large
站外同步服务尚未配置内网凭证|Internal credentials for external synchronization are not configured
站外同步服务配置无效|Invalid external synchronization service configuration
站外同步服务必须使用 HTTPS|The external synchronization service must use HTTPS
站外同步服务暂时无法连接|The external synchronization service is temporarily unreachable
站外同步服务返回了无效结果|The external synchronization service returned an invalid result
这篇文章还没有同步到该平台|This article has not been synced to that platform
该平台暂不支持在站内删除文章，请到平台后台操作|That platform does not support deleting articles here. Please delete it in the platform console
公众号文章请到公众号后台删除，站内暂不支持|WeChat MP articles must be deleted in the WeChat MP console
站外删除暂时不可用|External deletion is temporarily unavailable
站外同步记录已被其他操作更新，请刷新后重试|The sync record was updated by another action. Please refresh and try again
站外删除结果暂不可确认|The external deletion result cannot be confirmed yet
这篇文章没有记录到 CSDN 文章编号，无法在平台内删除|No CSDN article id was recorded for this article, so it cannot be deleted here
CSDN 文章标识非法|Invalid CSDN article identifier
站外文章列表参数非法|Invalid external article listing parameters
CSDN 列表参数非法|Invalid CSDN listing parameters
掘金列表参数非法|Invalid Juejin listing parameters
公众号列表参数非法|Invalid WeChat MP listing parameters
当前公众号未认证，只能存草稿箱|This WeChat MP account is unverified, so articles can only be saved as drafts
CSDN 存草稿尚未验证，暂不可用|Saving a CSDN draft is not verified yet and is unavailable
读取微信公众号草稿箱请求超时或网络异常|Reading the WeChat MP draft box timed out or the network failed
读取微信公众号已发布列表请求超时或网络异常|Reading the WeChat MP published list timed out or the network failed
请完整填写供应商和模型|Please fill in both the provider and the model
站外文章列表暂不可用|External article listing is temporarily unavailable
站外文章列表返回了无效结果|The external article listing returned an invalid result
站外文章删除参数非法|Invalid external article deletion parameters
站外文章删除暂不可用|External article deletion is temporarily unavailable
站外文章删除返回了无效结果|The external article deletion returned an invalid result
当前公众号不支持站内删除文章|This WeChat MP account does not support deleting articles from here
不支持的平台|That platform is not supported
掘金文章标识非法|Invalid Juejin article identifier
掘金文章标识无效|Invalid Juejin article identifier
博客模型阶段结果不是有效 JSON|The blog model stage result is not valid JSON
博客模型阶段结果格式无效|Invalid blog model stage result format
模型未返回可用的文章标题或正文|The model returned no usable article title or content
请输入主题或日记|Please enter a topic or journal entry
请求幂等标识不能超过 64 个字符|The request idempotency key must not exceed 64 characters
博客生成助手任务不存在|The blog generation task does not exist
当前文章尚未准备好，不能修改|The article is not ready for revision
当前任务状态不能启动|The task cannot be started in its current state
任务状态已变化，请重试|The task state has changed. Please try again
博客生成助手执行权已失效|The blog generation execution lease has expired
文章正文超过 D1 内嵌上限，OSS 存储尚未配置|The article exceeds the D1 inline limit and OSS storage is not configured
文章尚未生成完成|The article has not finished generating
博客正文 OSS 存储尚未配置|OSS storage for blog content is not configured
文章标题格式不正确|Invalid article title format
文章摘要格式不正确|Invalid article summary format
文章分类格式不正确|Invalid article category format
文章分类不存在|The article category does not exist
请先选择文章分类|Select an article category first
分类暂不可用|Categories are temporarily unavailable
请选择贴图分类并检查标签|Select a picture post category and check the tags
分类参数无效|Invalid category parameters
请提供有效的分类标识和名称|Provide a valid category ID and name
分类标识或名称已存在|The category ID or name already exists
模型未返回文章分类|The model did not return a category
分类服务不可用|The category service is unavailable
请用 list_categories 查询并指定 categoryId|Call list_categories and specify a categoryId
文章分类不存在，请重新查询分类（MCP: list_categories）|Unknown category. Refresh categories using list_categories in MCP
请选择贴图分类|Select a picture post category
封面图片地址格式不正确|Invalid cover image URL format
文章标签格式不正确|Invalid article tag format
文章正文格式不正确|Invalid article content format
文章正文不能超过 2 MiB|Article content must not exceed 2 MiB
至少提供一个需要更新的字段|Provide at least one field to update
状态不能为空|A status is required
不支持的文章状态|Unsupported article status
仅回收站中的文章可以彻底删除|Only articles in the recycle bin can be permanently deleted
无权操作该文章|You do not have permission to modify this article
状态参数必须是 0、1 或 -1|The status must be 0, 1 or -1
用户 ID 无效|Invalid user ID
媒体 URL 无效|Invalid media URL
仅接受 HTTPS 图片素材|Image assets must use HTTPS URLs
图片内容不能为空|Image content is required
图片大小不能超过 20MB|The image must not exceed 20 MB
仅支持有效的 PNG、JPEG、WebP 或 GIF 图片|Only valid PNG, JPEG, WebP or GIF images are supported
生成元数据过长|The generation metadata is too long
生成元数据格式无效|Invalid generation metadata format
定时发文计划不存在|The scheduled publishing plan does not exist
计划正在执行，请稍后重试|The plan is running. Please try again later
一次性计划不支持手动触发|One-time plans cannot be triggered manually
博客模型没有生成可发布的标题和正文|The blog model did not generate a publishable title and content
计划引用的知识材料读取服务尚未配置|The service for reading plan knowledge materials is not configured
计划引用的知识材料不存在或无法读取|The plan's knowledge material does not exist or cannot be read
系列草案请求标识无效|Invalid series draft request ID
只有草案可以修改|Only drafts can be edited
草案已变化，请刷新后重试|The draft has changed. Please refresh and try again
系列草案已启用或已变化|The series draft is already enabled or has changed
系列文章数量超过当前计划额度，请减少篇数或清理已有计划|The series exceeds your plan quota. Reduce its size or remove existing plans
系列草案已被其他请求启用|The series draft was enabled by another request
系列操作无效|Invalid series operation
当前系列没有可重试的失败计划|This series has no failed plans to retry
当前系列状态无法执行该操作|This operation is unavailable in the current series state
系列计划不存在|The series plan does not exist
每日主题需要是 1-30 个完整主题，且数量与计划天数一致|Provide 1–30 complete daily topics, matching the number of plan days
每日主题不能重复|Daily topics must be unique
系列天数需在 1-30 之间|The series must span 1–30 days
时区无效|Invalid time zone
开始日期格式应为 YYYY-MM-DD|The start date must use YYYY-MM-DD
发布时间格式应为 HH:mm|The publishing time must use HH:mm
不支持的 AI 写作方向|Unsupported AI writing direction
发布模式无效|Invalid publishing mode
发布平台选择无效|Invalid publishing platform selection
选择的平台尚未开放发布|Publishing is not available for the selected platform
每天最多设置5个发送时间，格式应为 HH:mm|Set up to 5 daily delivery times using HH:mm
计划日期格式应为 YYYY-MM-DD|The plan date must use YYYY-MM-DD
计划日期无效|Invalid plan date
一次性计划必须设置执行日期|A one-time plan requires an execution date
一次性计划的执行时间必须晚于当前时间|A one-time plan must be scheduled in the future
每周计划必须设置执行日期|A weekly plan requires execution days
无法计算计划的下次执行时间|Unable to calculate the next execution time
请输入文章主题|Please enter an article topic
计划开关值无效|Invalid plan enabled value
计划类型只支持 DAILY / WEEKLY / ONCE|The plan type must be DAILY, WEEKLY or ONCE
一次性和每周计划必须设置执行日期|One-time and weekly plans require execution dates
不支持的 AI 规划方向|Unsupported AI planning direction
幂等请求标识格式不正确|Invalid idempotency request key format
知识材料 ID 无效|Invalid knowledge material ID
博客选题服务尚未配置|The blog topic service is not configured
主题数量需在 1-30 之间|The number of topics must be between 1 and 30
博客选题服务暂不可用|The blog topic service is temporarily unavailable
计划天数需在 1-30 之间|The plan must span 1–30 days
触发时间格式应为 HH:mm|The trigger time must use HH:mm
每日主题必须完整且不重复，数量需与计划天数一致|Daily topics must be complete, unique and match the number of plan days
定时发文计划数量已达到上限，请先暂停或删除部分计划|The publishing plan limit has been reached. Pause or delete some plans first
过去24小时创建的定时发文计划已达到上限|The publishing plan creation limit for the past 24 hours has been reached
该幂等请求标识已被删除计划使用，请生成新的标识|This idempotency key was used by a deleted plan. Generate a new key
计划执行中、已取消、已完结或已失败，暂不能修改|Running, cancelled, completed or failed plans cannot be edited
计划状态已变化，请刷新后重试|The plan state has changed. Please refresh and try again
计划操作无效|Invalid plan operation
计划操作只支持 PAUSED / RESUME / CANCELLED|The plan operation must be PAUSED, RESUME or CANCELLED
当前状态无法执行该操作|This operation is unavailable in the current state
计划正在执行，暂不能删除|The plan is running and cannot be deleted yet
一次性计划只能预览一个执行时间|Only one execution time can be previewed for a one-time plan
计划执行记录不存在|The plan execution record does not exist
知识材料验证服务尚未配置|The knowledge material validation service is not configured
知识材料不存在或无权访问|The knowledge material does not exist or you do not have access
知识材料验证服务暂不可用|The knowledge material validation service is temporarily unavailable
幂等键格式不正确|Invalid idempotency key format
该幂等键已用于其他文章内容|This idempotency key was used for different article content
任务发送时间无效|Invalid task delivery time
邮件提醒格式不正确|Invalid email reminder format
收件邮箱格式不正确|Invalid recipient email address
邮件主题格式不正确|Invalid email subject format
邮件内容格式不正确|Invalid email body format
发送频率只支持 ONCE / DAILY / WEEKLY / MONTHLY / CUSTOM|The delivery frequency must be ONCE, DAILY, WEEKLY, MONTHLY or CUSTOM
发送时间格式应为 HH:mm|The delivery time must use HH:mm
请选择每周几发送（1-7，周一到周日）|Select a weekday from 1 (Monday) to 7 (Sunday)
请选择每月几号发送（1-31）|Select a day of the month from 1 to 31
自定义间隔天数需在 1-365 之间|The custom interval must be between 1 and 365 days
请选择有效的发送时间|Please select a valid delivery time
该幂等请求标识已被删除任务使用，请生成新的标识|This idempotency key was used by a deleted task. Generate a new key
定时邮件任务已达到创建上限|The scheduled email task creation limit has been reached
不支持的任务状态筛选|Unsupported task status filter
请选择任务状态|Please select a task status
任务状态只支持 PENDING 或 PAUSED|The task status must be PENDING or PAUSED
当前状态无法暂停|The task cannot be paused in its current state
当前状态无法恢复|The task cannot be resumed in its current state
计划发送时间已过，请删除后重新创建任务|The delivery time has passed. Delete and recreate the task
无法恢复该周期任务|Unable to resume this recurring task
任务状态已变化，请刷新后重试|The task state has changed. Please refresh and try again
邮件正在发送，暂时不能删除|The email is being sent and cannot be deleted yet
定时邮件任务不存在|The scheduled email task does not exist
已达到 CSDN 每日同步上限|The daily CSDN synchronization limit has been reached
CSDN 同步过于频繁，请稍后再试|CSDN synchronization is too frequent. Please try again later
站外发布正在处理中|External publishing is in progress
文章正文不可用|The article content is unavailable
站外发布记录已被其他请求接管|Another request has taken over this external publishing record
站外发布暂时不可用|External publishing is temporarily unavailable
文章正文超过 Worker 传输限制|The article content exceeds the Worker transfer limit
博客选题请求参数无效|Invalid blog topic request parameters
测验服务暂不可用|The quiz service is temporarily unavailable
测验会话 ID 格式不正确|Invalid quiz session ID format
媒体素材服务暂不可用|The media asset service is temporarily unavailable
请提供有效的 assetId 或 assetIds|Provide a valid assetId or assetIds
素材编号必须为正整数|Asset IDs must be positive integers
素材图片不存在或无权访问|The asset image does not exist or you do not have access
测验会话不存在|The quiz session does not exist
测验会话不属于当前对话，请重新开始测验|The quiz session belongs to another conversation. Please start a new quiz
测验会话已过期，请重新开始测验|The quiz session has expired. Please start a new quiz
测验正在评分，请稍后重试|The quiz is being graded. Please try again later
必须逐题给出题目、用户作答和得分，没有证据的分数不予记录|Provide a prompt, user answer and score for each question; unsupported scores cannot be recorded
每道题都要写清题目|Provide a clear prompt for every question
每道题都要给出得分 credit（0 到 1），不能留空|Every question requires a credit score between 0 and 1
知识不存在|The knowledge item does not exist
博客模型选题结果格式无效|Invalid blog model topic result format
博客模型请求参数无效|Invalid blog model request parameters
博客模型研究阶段参数无效|Invalid blog model research stage parameters
背诵音转文功能尚未启用|Recitation transcription is disabled
背诵材料不存在|The recitation material does not exist
录音请求标识不能为空|A recording request ID is required
录音请求标识不能超过64个字符|The recording request ID must not exceed 64 characters
无法创建背诵任务|Unable to create the recitation task
录音上传失败，请稍后重试|Unable to upload the recording. Please try again later
录音请求标识已用于另一条知识|The recording request ID was used for another knowledge item
仅支持 mp3、aac、wav、m4a、ogg、opus 或 amr 录音|Recordings must use mp3, aac, wav, m4a, ogg, opus or amr
背诵原文必须包含中文、字母或数字|The recitation text must contain Chinese characters, letters or numbers
材料标题格式不正确|Invalid material title format
材料标题不能超过100个字符|The material title must not exceed 100 characters
背诵原文格式不正确|Invalid recitation text format
背诵原文不能为空|Recitation text is required
背诵原文不能超过10000个字符|Recitation text must not exceed 10,000 characters
背诵音转文处理器尚未配置|The recitation transcription processor is not configured
录音任务不存在|The recording task does not exist
不支持的知识类型|Unsupported knowledge type
不支持的测试方式|Unsupported test mode
微信发货通知格式无效|Invalid WeChat delivery notification format
微信虚拟支付尚未在管理台启用|WeChat virtual payment is not enabled in the admin console
订阅商品不存在或未启用|The subscription product does not exist or is disabled
微信支付身份服务暂不可用|The WeChat payment identity service is temporarily unavailable
创建虚拟支付订单失败|Unable to create the virtual payment order
支付订单不存在|The payment order does not exist
支付订单商品不匹配|The product does not match the payment order
订单已支付或已过期，请重新选择商品|The order is paid or expired. Please select the product again
微信支付身份与订单不一致|The WeChat payment identity does not match the order
微信虚拟支付尚未配置|WeChat virtual payment is not configured
微信虚拟支付查单暂不可用|WeChat virtual payment order queries are temporarily unavailable
微信订单实付金额与本地订单不一致|The paid WeChat amount does not match the local order
微信支付订单信息不完整|The WeChat payment order information is incomplete
微信发货通知字段无效|Invalid WeChat delivery notification fields
微信发货通知与本地订单不一致|The WeChat delivery notification does not match the local order
微信支付订单号与本地订单不一致|The WeChat payment order number does not match the local order
订单当前状态不允许发货|Delivery is not allowed in the current order state
订阅权益发放暂不可用|Subscription entitlement delivery is temporarily unavailable
支付订单状态更新失败，请稍后重试|Unable to update the payment order state. Please try again later
Content 发布服务尚未配置|The content publishing service is not configured
Content 发布服务地址无效|Invalid content publishing service URL
Content 发布服务必须使用 HTTPS|The content publishing service must use HTTPS
站外同步结果暂不可确认|The external synchronization result cannot be confirmed yet
Content 发布服务鉴权失败，请检查服务凭证配置|Content publishing service authentication failed. Check the service credentials
Content 发布服务响应无效|Invalid content publishing service response
Content 发布服务返回了无效结果|The content publishing service returned an invalid result
CSDN 接口响应过大|The CSDN API response is too large
CSDN 接口响应格式无效|Invalid CSDN API response format
CSDN 授权已失效|CSDN authorization has expired
CSDN 接口签名尚未配置|CSDN API signing is not configured
CSDN 接口响应超时|The CSDN API timed out
CSDN 接口暂时无法连接|The CSDN API is unreachable
CSDN 接口暂不可用|The CSDN API is temporarily unavailable
CSDN 今日保存数量已达上限（每天 3 篇），请明天再试|The CSDN daily save limit of 3 articles has been reached. Please try again tomorrow
CSDN 账号信息格式无效|Invalid CSDN account information format
CSDN 发布凭证尚未配置|CSDN publishing credentials are not configured
文章图片数量超过限制|The article contains too many images
文章格式无法转换|The article format cannot be converted
CSDN 发布响应缺少文章信息|The CSDN publishing response has no article information
CSDN 图片上传返回了无效地址|The CSDN image upload returned an invalid URL
CSDN 请求签名失败|CSDN request signing failed
掘金目录返回了无效 ID|The Juejin category returned an invalid ID
掘金目录返回了无效名称|The Juejin category returned an invalid name
掘金接口响应过大|The Juejin API response is too large
掘金接口响应超时|The Juejin API timed out
掘金接口暂时无法连接|The Juejin API is unreachable
掘金接口响应格式无效|Invalid Juejin API response format
掘金授权已失效|Juejin authorization has expired
掘金账号接口暂不可用|The Juejin account API is temporarily unavailable
掘金账号信息格式无效|Invalid Juejin account information format
掘金分类标签格式无效|Invalid Juejin category tag format
掘金标签格式无效|Invalid Juejin tag format
掘金草稿创建响应无效|Invalid Juejin draft creation response
掘金发布响应无效|Invalid Juejin publishing response
掘金目录响应格式无效|Invalid Juejin category response format
掘金接口地址无效|Invalid Juejin API URL
平台扫码授权尚未配置浏览器服务|The browser service for platform QR authorization is not configured
浏览器授权服务返回了无效会话|The browser authorization service returned an invalid session
浏览器授权服务返回了无效 Cookie 状态|The browser authorization service returned an invalid cookie state
平台扫码授权服务暂时不可用|The platform QR authorization service is temporarily unavailable
浏览器授权服务返回了无效响应|The browser authorization service returned an invalid response
浏览器授权操作失败|The browser authorization operation failed
平台授权会话参数无效|Invalid platform authorization session parameters
平台浏览器服务地址配置无效|Invalid platform browser service URL configuration
浏览器授权响应超过允许大小|The browser authorization response exceeds the size limit
CSDN 授权已失效，请重新授权|CSDN authorization has expired. Please authorize again
CSDN 文章载荷非法|Invalid CSDN article body
掘金目录游标未推进|The Juejin category cursor did not advance
掘金目录返回空数据|The Juejin category returned empty data
掘金草稿创建失败|Unable to create the Juejin draft
掘金文章发布失败|Unable to publish the Juejin article
无法取得平台授权会话|Unable to obtain the platform authorization session
平台授权会话状态异常|Unexpected platform authorization session state
平台授权会话已取消|The platform authorization session was cancelled
微信公众号授权已失效，请重新绑定|WeChat Official Account authorization has expired. Please link it again
暂未读取到微信公众号账号资料，请重新绑定|WeChat Official Account details could not be read. Please link it again
平台授权已失效，请重新授权|Platform authorization has expired. Please authorize again
平台凭证无法读取，请重新授权|The platform credentials cannot be read. Please authorize again
授权已更改，请重新验证账号|Authorization has changed. Please verify the account again
微信公众号账号资料格式不正确|Invalid WeChat Official Account profile format
微信公众号授权已更改，请重新读取账号资料|WeChat Official Account authorization has changed. Please reload its profile
平台授权会话无法读取|The platform authorization session cannot be read
平台凭证格式不正确|Invalid platform credential format
平台凭证信息不完整|The platform credential information is incomplete
未检测到该平台的登录会话|No sign-in session was found for this platform
平台凭证加密密钥尚未配置|The platform credential encryption key is not configured
平台凭证加密密钥配置无效|Invalid platform credential encryption key configuration
授权任务已过期，请重新发起|The authorization task has expired. Please start again
授权任务不存在|The authorization task does not exist
授权任务已处理或已取消|The authorization task has been processed or cancelled
授权任务参数无效|Invalid authorization task parameters
文件不能为空|A file is required
文件大小超过限制（最大 50MB）|The file exceeds the 50 MB size limit
文件上传失败，请稍后重试|Unable to upload the file. Please try again later
批量上传文件数量无效|Invalid batch upload file count
批量上传总大小超过 50MB|The total batch upload size exceeds 50 MB
导出类型不正确|Invalid export type
未找到对应技能|The requested skill was not found
Skill自动沉淀失败|Unable to save the learned skill automatically
任务被中断（连接断开或服务异常），请重试。|The task was interrupted (connection lost or service error). Please try again.
单轮请求次数超出运行上限，请发送“继续”完成剩余步骤。|This turn reached the per-turn request limit. Reply "continue" to finish the remaining steps.
模型服务繁忙，请稍后重试|The model service is busy. Please try again later
模型服务凭据无效，请联系管理员|Invalid model service credentials. Contact an administrator
模型服务暂时不可用，请稍后重试|The model service is temporarily unavailable. Please try again later
GitHub Actions 触发地址发生重定向，已拒绝转发凭据|The GitHub Actions dispatch URL redirected; credential forwarding was refused
验证器加密密钥配置无效|Invalid authenticator encryption key configuration
验证器加密服务尚未配置|The authenticator encryption service is not configured
验证器密钥无法读取，请重新导入该账号|The 2FA secret cannot be read. Please import this account again
2FA 密钥长度无效，请检查密钥是否完整|Invalid 2FA secret length. Check that the secret is complete
2FA 密钥格式不正确，仅支持 Base32 字符（A-Z、2-7）|Invalid 2FA secret format. Only Base32 characters (A-Z, 2-7) are supported
不支持的动态口令算法，仅支持 SHA1、SHA256、SHA512|Unsupported TOTP algorithm. Only SHA1, SHA256, and SHA512 are supported
动态口令位数仅支持 6、7 或 8 位|TOTP digits must be 6, 7, or 8
动态口令刷新周期须为 10 到 120 秒之间的整数|TOTP period must be an integer between 10 and 120 seconds
时间计数器无效|Invalid time counter
无效的 otpauth 二维码链接|Invalid otpauth QR URI
暂不支持基于计数器的 HOTP 令牌，仅支持标准基于时间的 TOTP 令牌|Counter-based HOTP tokens are not supported; only standard time-based TOTP tokens are supported
无效的 otpauth 令牌类型，仅支持 TOTP|Invalid otpauth token type; only TOTP is supported
二维码账号标签编码无效|Invalid QR account label encoding
2FA 验证器服务暂不可用，请检查数据库迁移|2FA authenticator service is temporarily unavailable. Check database migrations
2FA 验证器服务暂不可用|2FA authenticator service is temporarily unavailable
请填写服务名称或账号名称|Enter a service name or account name
2FA 令牌数量已达 200 条上限|You have reached the 200-token limit
该 2FA 密钥已存在，无需重复添加|This 2FA secret already exists
未检测到可导入的 2FA 账号|No importable 2FA accounts were found
单次批量导入最多支持 100 个 2FA 账号|Up to 100 2FA accounts can be imported per batch
2FA 令牌不存在|2FA token not found
排序参数无效|Invalid sort order
音频转码返回格式无效|The audio transcoding service returned an invalid format
音乐扒谱返回数据格式无效|The music transcription service returned invalid data
音乐扒谱返回结构无效|The music transcription service returned an invalid response structure
音乐扒谱结果缺少乐谱字段|The music transcription result is missing score fields
该音频无法解码或未检测到清晰旋律音高|Unable to decode this audio or detect a clear melody pitch
音频处理服务繁忙，请稍后重试|The audio processing service is busy. Please try again later
音频模型返回了空响应|The audio model returned an empty response
音频模型响应过大|The audio model response is too large
音频模型返回格式无效|The audio model returned an invalid format
音频模型返回结构无效|The audio model returned an invalid response structure
语音转写服务请求超时或网络异常|The speech transcription request timed out or encountered a network error
当前模型网关不支持该语音转写模型|The current model gateway does not support this speech transcription model
语音服务凭据无效，请联系管理员|Invalid speech service credentials. Contact an administrator
语音识别服务繁忙，请稍后重试|The speech recognition service is busy. Please try again later
语音转写服务暂不可用|The speech transcription service is temporarily unavailable
语音转写失败|Speech transcription failed
腾讯云语音识别接入域名配置无效|Invalid Tencent Cloud ASR endpoint configuration
腾讯云语音识别接入域名必须是 asr*.tencentcloudapi.com|Tencent Cloud ASR endpoint must match asr*.tencentcloudapi.com
腾讯云语音识别地域配置无效|Invalid Tencent Cloud ASR region configuration
腾讯云语音识别引擎类型配置无效|Invalid Tencent Cloud ASR engine configuration
腾讯云语音识别已启用，但尚未在管理端配置 SecretId 或 SecretKey|Tencent Cloud ASR is enabled, but SecretId or SecretKey is not configured in the admin console
腾讯云语音识别返回了空响应|Tencent Cloud ASR returned an empty response
腾讯云语音识别响应过大|Tencent Cloud ASR response is too large
腾讯云语音识别返回格式无效|Tencent Cloud ASR returned an invalid format
腾讯云语音识别返回结构无效|Tencent Cloud ASR returned an invalid response structure
腾讯云语音识别凭据无效，请检查管理端配置|Invalid Tencent Cloud ASR credentials. Check the admin console configuration
腾讯云语音识别额度已用完或请求过于频繁|Tencent Cloud ASR quota exhausted or requests are too frequent
音频格式不受支持或无法识别，请重试|Audio format is unsupported or could not be recognized. Please try again
录音请控制在 60 秒以内|Please keep voice recordings within 60 seconds
当前录音格式暂不被腾讯云语音识别支持，请刷新页面后重试|This recording format is not supported by Tencent Cloud ASR. Refresh the page and try again
腾讯云语音识别服务请求超时或网络异常|The Tencent Cloud ASR request timed out or encountered a network error
当前模型不支持 Ultra，请刷新并重新选择推理档位|The current model does not support Ultra. Refresh and choose another reasoning level
音频理解模型请求超时或网络异常|The audio understanding request timed out or encountered a network error
当前模型网关未启用 input_audio 音频理解模型|The current model gateway does not enable an input_audio understanding model
音频模型凭据无效，请联系管理员|Invalid audio model credentials. Contact an administrator
音频理解模型服务繁忙，请稍后重试|The audio understanding service is busy. Please try again later
音频理解服务暂不可用|The audio understanding service is temporarily unavailable
音频理解模型未返回有效描述|The audio understanding model did not return a valid description
音频理解失败|Audio understanding failed
请传入有效的音频附件 ID（attachmentId）|Provide a valid audio attachment ID (attachmentId)
音频识别模型尚未配置|The audio recognition model is not configured
未能从该音频提取有效内容|Unable to extract readable content from this audio
音乐扒谱服务尚未配置（需配置 DOCUMENT_CONVERTER_URL 与 DOCUMENT_CONVERTER_TOKEN）|The music transcription service is not configured (configure DOCUMENT_CONVERTER_URL and DOCUMENT_CONVERTER_TOKEN)
读取音频附件失败|Unable to read the audio attachment
音频工具执行失败|The audio tool failed to execute
手机号绑定服务暂不可用，请稍后重试|Phone binding service is temporarily unavailable. Please try again later
请先绑定手机号后再确认扫码登录|Bind a verified phone number before confirming QR sign-in
请先通过手机号验证完成账号绑定|Verify and bind a phone number to complete account setup
微信登录需绑定已验证手机号，暂不支持跳过绑定|WeChat sign-in requires a verified phone number and cannot skip binding
请先绑定已验证手机号|Bind a verified phone number first
关联确认凭证无效或已过期，请重新验证手机号|The link confirmation credential is invalid or expired. Please verify your phone number again
关联目标账号不存在，请重新登录|The target account does not exist. Please sign in again
该手机号关联的账号已被禁用，请联系管理员|The account bound to this phone number has been disabled. Please contact an administrator
目标账号手机号状态已变更，请重新登录|The phone binding state of the target account has changed. Please sign in again
该手机号所属账号已绑定其他邮箱，请使用原登录方式登录后在账号设置中处理|The account for this phone number is already bound to another email. Sign in with the original method and manage it in Account Settings
邮箱关联失败，该邮箱已被占用或账号状态已变更|Unable to link email because it is already in use or the account state changed
该手机号所属账号已绑定其他微信，请使用原登录方式登录后在账号设置中处理|The account for this phone number is already bound to another WeChat account. Sign in with the original method and manage it in Account Settings
微信关联失败，该微信已被占用或账号状态已变更|Unable to link WeChat because it is already in use or the account state changed
当前账号已绑定其他手机号，请在账号设置中处理|This account is already bound to another phone number. Manage it in Account Settings
该手机号已绑定其他账号，请更换手机号或使用该手机号登录|This phone number is already bound to another account. Use a different phone number or sign in with this phone number
手机号绑定失败，请重试|Unable to bind phone number. Please try again
该邮箱已关联其他账号，请重新登录|This email is already linked to another account. Please sign in again
账号创建冲突，请重试|Account creation conflicted. Please try again
该微信已关联其他账号，请重新登录|This WeChat account is already linked to another account. Please sign in again
该微信公众号 AppID 已被其他账号绑定|This WeChat Official Account AppID is already bound to another account
微信 API IP 白名单未放行当前服务器出口 IP，请先配置白名单|The WeChat API IP whitelist has not allowed the current server egress IP. Configure the whitelist first
微信公众号 AppID 无效，请核对后重试|Invalid WeChat Official Account AppID. Check and try again
微信公众号 AppSecret 无效或已重置，请重新填写|Invalid or reset WeChat Official Account AppSecret. Enter it again
当前公众号无此微信接口权限，个人订阅号仅支持同步至草稿箱|This Official Account lacks permission for this WeChat API. Personal accounts only support syncing to drafts
微信接口调用频次超限，请稍后再试|WeChat API rate limit exceeded. Please try again later
文章内容超出微信公众号草稿长度限制|The article content exceeds the WeChat Official Account draft length limit
微信公众号接口调用失败，请检查配置或稍后重试|WeChat Official Account API call failed. Check your configuration or retry later
微信代理服务地址配置无效|Invalid WeChat proxy service URL configuration
微信代理服务地址必须使用 HTTPS|The WeChat proxy service URL must use HTTPS
无法连接微信公众号接口或代理服务器|Unable to reach the WeChat Official Account API or proxy server
阿里云微信代理密钥校验失败，请检查代理配置|WeChat proxy token verification failed. Check the proxy configuration
微信公众号未返回有效访问令牌|WeChat Official Account did not return a valid access token
上传微信公众号封面素材失败|Failed to upload the WeChat Official Account cover image
微信公众号未返回有效封面素材 ID|WeChat Official Account did not return a valid cover media ID
创建微信公众号草稿请求超时或网络异常|Creating the WeChat Official Account draft timed out or encountered a network error
更新微信公众号草稿请求超时或网络异常|Updating the WeChat Official Account draft timed out or encountered a network error
仅微信公众号支持更新已同步的草稿；CSDN 与掘金重复同步会产生重复文章|Only WeChat Official Account drafts can be updated after syncing; re-syncing to CSDN or Juejin would create duplicate articles
目前仅微信公众号支持更新已同步的草稿；CSDN 与掘金重复同步会产生重复文章|Currently only WeChat Official Account drafts can be updated after syncing; re-syncing to CSDN or Juejin would create duplicate articles
该同步工具只支持微信公众号原地更新；掘金请按草稿形态同步，CSDN 重复同步会新增一篇公开文章|This sync tool only supports in-place updates for WeChat Official Account drafts; sync Juejin as a draft, and re-syncing CSDN adds another public article
CSDN 重复同步会新增一篇公开文章，暂不支持原地更新|Re-syncing to CSDN adds another public article, so in-place updates are not supported
掘金只有草稿支持原地更新，已发布文章请先在平台侧处理|Only Juejin drafts support in-place updates; handle published articles on the platform first
该文章在掘金已发布，不能改写为草稿；请先取消同步再重新存草稿|This article is already published on Juejin and cannot be turned back into a draft; cancel the sync first and then save a new draft
微信已返回草稿编号，但贴图内容未核实，请检查草稿箱；再次同步只会重新核对|WeChat returned a draft ID but the pictures could not be verified. Check drafts. Syncing again will only repeat verification
读取贴图原图失败，请稍后重试|Could not read the original image. Please try again later
微信贴图服务未配置|WeChat picture drafts are not configured
请先查看本集微信贴图预览，再确认同步|Preview this episode before confirming the WeChat draft
贴图预览已变更，请重新确认|The picture preview has changed. Please confirm again
贴图原图不完整，请重新预览|Some original images are missing. Please preview again
请填写有效的微信文章链接|Enter a valid WeChat article link
请填写微信公众平台已发布文章的 HTTPS 链接|Enter the HTTPS link to the published WeChat article
微信同步记录已变更，请刷新后再试|The WeChat record changed. Refresh and try again
贴图服务不可用|Picture post service unavailable
贴图参数无效|Invalid picture post
贴图素材不存在|Picture asset not found
贴图文案不能包含额外图片或隐藏标记|Remove extra images and hidden markup from the caption
本地贴图已修改或移入回收站，请在文章管理中核对|The local picture post was edited or trashed. Check it in article management
已发布的微信文章不能覆盖为草稿|Published WeChat posts cannot be overwritten with drafts
贴图需要 1–20 张图、最多 32 字标题和 1–1000 字文案|Use 1–20 images, a title up to 32 characters and a caption of 1–1000 characters
贴图原图不完整，请使用自己的媒体库原图|Select the original images from your media library
无法匹配贴图记录|No matching picture record
贴图管理服务不可用|Picture management unavailable
微信贴图仅支持原生草稿，请核对素材与文案|WeChat picture posts support native drafts only. Check the assets and caption
公众号已变更，请重新确认|The WeChat account changed. Confirm it again
历史投递结果未知，请先核对公众号草稿箱|Previous delivery is uncertain. Check the WeChat draft box
未找到匹配的历史贴图，未投递|No historical receipt matched. Nothing was sent
同步关联参数格式不正确|Invalid sync link parameters
同步关联参数不能为空|Sync link parameters are required
不支持的同步平台|Unsupported sync platform
站外产物标识格式不正确|Invalid external identifier
站外链接格式不正确|Invalid external link
站外链接必须是 http/https 地址|External links must use HTTP or HTTPS
同步产物形态必须是 draft 或 published|Delivery must be draft or published
同步记录已变化或正在投递，请刷新后重试|Sync record changed or delivery is in progress. Refresh and retry
贴图参数与本地文章不一致|Picture details do not match the local post
status 只能是 0（草稿）或 1（公开）|Status must be 0 (draft) or 1 (published)
贴图预览参数无效|Invalid picture preview
无法确认微信贴图草稿结果|The WeChat picture draft could not be confirmed
图片服务未配置|The image service is not configured
请先连接微信公众号开发者账号|Connect a WeChat Official Account developer account first
公众号绑定已变更，请重新确认目标账号|The connected WeChat account has changed. Confirm the destination again
该预览已提交，请先核对原公众号草稿箱，未重复投递|This preview was already submitted. Check the original account’s drafts. No duplicate was sent
微信公众号未返回草稿 ID|WeChat Official Account did not return a draft ID
提交微信公众号正式发表请求失败|Failed to submit the WeChat Official Account publication request
微信公众号接口响应过大|The WeChat Official Account API response is too large
微信公众号接口响应为空|The WeChat Official Account API response is empty
微信公众号接口响应格式无效|Invalid WeChat Official Account API response format
微信公众号 AppID 格式不正确（应为 wx 开头 18 位字符）|Invalid WeChat Official Account AppID format (must start with wx and contain 18 characters)
请填写微信公众号 AppSecret|Enter the WeChat Official Account AppSecret
微信公众号 AppSecret 格式不正确|Invalid WeChat Official Account AppSecret format
公众号主体类型参数无效|Invalid Official Account type parameter
公众号工作模式参数无效|Invalid Official Account integration mode parameter
公众号默认发布动作参数无效|Invalid Official Account publish action parameter
公众号名称长度不能超过 100 个字符|The Official Account name must not exceed 100 characters
开启消息自动回复模式时必须填写微信回调 Token|A WeChat callback Token is required when message auto-reply mode is enabled
微信回调 Token 须为 3 到 32 位英文或数字|The WeChat callback Token must contain 3 to 32 alphanumeric characters
EncodingAESKey 须为 43 位英文或数字|EncodingAESKey must contain 43 alphanumeric characters
自动回复文案长度不能超过 600 个字符|The auto-reply text must not exceed 600 characters
请先在发布平台连接中配置微信公众号 AppID 与 AppSecret|Configure your WeChat Official Account AppID and AppSecret in Platform Connections first
微信回调验证参数无效|Invalid WeChat webhook verification parameters
微信回调签名校验失败|WeChat webhook signature verification failed
微信回调消息格式无效|Invalid WeChat webhook message format
未找到对应的微信公众号回调配置|No matching WeChat Official Account webhook configuration was found
当前公众号未启用消息自动回复模式|Message auto-reply mode is not enabled for this Official Account
微信公众号配置参数格式不正确|Invalid WeChat Official Account configuration parameters
微信公众号配置服务暂不可用|The WeChat Official Account configuration service is temporarily unavailable
微信回调消息过大|The WeChat webhook payload is too large
微信公众号消息回调暂不可用|The WeChat Official Account webhook is temporarily unavailable
微信跳转服务暂不可用，请稍后重试|WeChat redirect service is temporarily unavailable. Please try again later
微信公众号发布服务暂不可用|The WeChat Official Account publishing service is temporarily unavailable
文章同步仅支持有效文章 ID 和 CSDN/掘金/微信公众号平台|Article synchronization only supports valid post IDs and CSDN, Juejin, or WeChat Official Account platforms
AI 回复提示词长度不能超过 1000 个字符|The AI reply prompt must not exceed 1000 characters
发布平台状态服务尚未配置|The publishing platform status service is not configured
发布平台状态服务暂时无法连接|Unable to reach the publishing platform status service
查询发布平台连接状态失败|Failed to query publishing platform connection status
平台连接状态查询服务尚未配置|The platform connection status query service is not configured
站外同步服务地址配置无效|Invalid external publishing service URL configuration
站外同步服务地址必须使用 HTTPS|The external publishing service URL must use HTTPS
本地直发结果格式不正确|Invalid local browser-extension publish result format
文章同步仅支持有效文章 ID 和受支持的发布平台|Article synchronization only supports valid post IDs and supported publishing platforms
不支持的余额查询协议类型|Unsupported balance query protocol type
面板访问令牌过长|Panel access token is too long
面板用户 ID 过长|Panel user ID is too long
请选择支持的余额查询协议类型|Please select a supported balance query protocol type
余额查询参数格式不正确|Invalid balance query parameters
请先填写基础地址|Please enter the base URL first
该供应商未开启余额查询|Balance query is not enabled for this provider
代码沙箱服务尚未配置|The Python code sandbox service is not configured
代码沙箱暂不可用，请稍后重试|The Python code sandbox is temporarily unavailable. Please try again later
文件已上传，但交付记录未确认，请先核对附件|Files were uploaded but delivery is unconfirmed. Check the attachments first.
代码沙箱临时空间不足，本次执行已停止|The sandbox is out of temporary space. Execution stopped.
代码沙箱服务繁忙，请稍后重试|The Python code sandbox is busy. Please try again later
代码沙箱返回结果无效|The Python code sandbox returned an invalid result
代码沙箱输入或输出超出限制|The Python code sandbox input or output exceeded size limits
请提供非空且长度合法的 Python 代码|Provide non-empty Python code within the allowed length
单次最多挂载 5 个附件|A maximum of 5 attachments can be mounted per execution
请传入会话上下文中真实有效的 attachmentId|Provide a valid attachmentId from the current conversation
更新博客草稿时至少提供一个修改字段|Provide at least one field to update when editing a blog draft
文章正文查询服务尚未配置|The article content query service is not configured
媒体素材查询服务尚未配置|The media asset query service is not configured
文章更新服务尚未配置|The article update service is not configured
更新草稿需要有效的文章 ID（postId）|Updating a draft requires a valid article ID (postId)
更新草稿时至少需要提供一个修改字段|Provide at least one field to update the draft
文章标题不能为空且不超过 300 个字符|The article title is required and must not exceed 300 characters
分段参数无效|Invalid article segment parameters
查找片段无效|Invalid search text
内容服务未提供可编辑版本，禁止覆盖原文|No editable revision is available. The original article was not overwritten.
未收到正文编辑回执，请核实当前文章|Article update not confirmed. Check the current revision.
禁止直接覆盖全文|Direct replacement of the entire article is not allowed
恢复上一版正文需要用户审批|Restoring the previous article body requires your approval
请先用 get_blog_post 获取正文版本和原文片段|Use get_blog_post to read the body version and original text first
恢复正文不能同时修改其他字段|Restore the article body separately from other edits
请提交唯一的原文片段 before 和替换文本 after，不能整篇覆盖|Provide a unique original passage (before) and replacement text (after), not the entire article
当前没有该工具组|This tool group is unavailable
当前工具组中没有该工具|This tool is not available in the selected group
文章分段参数错误|Invalid article segment request
正文版本不可用，请重新读取文章|The article revision is unavailable. Read the article again.
文章分段范围或查找文本无效|Invalid article range or search text
文章分段起点超出正文|The segment starts beyond the article body
没有找到指定正文片段|The requested passage was not found
正文编辑参数无效|Invalid article edit
正文已变化，请重新读取后再修改|The article has changed. Read it again before editing.
请提供需要替换的唯一原文片段及新文本|Provide a unique original passage and its replacement
原文片段不存在或不唯一，请重新读取并补充相邻文字|The passage is missing or ambiguous. Read it again and include adjacent text.
局部编辑不能清空文章|A local edit cannot clear the article
禁止同时提交局部编辑和完整正文|Submit either a local edit or the full article, not both
正文版本冲突，请重新读取后再修改|Article revision conflict. Read the article again before editing.
更新后的文章正文不能为空|The updated article content must not be empty
图片或封面文件大小超出微信公众号接口限制|The image or cover file size exceeds the WeChat Official Account API limit
图片格式或尺寸不符合微信公众号接口要求|The image format or dimensions do not meet WeChat Official Account API requirements
文章标题超出微信公众号长度限制|The article title exceeds the WeChat Official Account length limit
文章摘要超出微信公众号长度限制|The article summary exceeds the WeChat Official Account length limit
提交微信公众号正式发表请求失败，但草稿已创建|Failed to submit the WeChat Official Account publish request, but the draft was created
插件能力格式不正确|Plugin capabilities are invalid
插件不存在|Plugin not found
插件暂未开放安装|This plugin is not available to install yet
请至少授权一项能力|Grant at least one capability
包含未知的插件能力|Contains an unknown plugin capability
授权回调参数不正确|The authorization callback parameters are invalid
插件授权暂未配置|Plugin authorization is not configured yet
插件尚未连接账号或授权已失效，请在插件页重新连接|The plugin is not connected or its authorization expired. Reconnect it on the plugins page
插件授权已过期，请在插件页重新连接|The plugin authorization expired. Reconnect it on the plugins page
插件授权已被撤销，请在插件页重新连接|The plugin authorization was revoked. Reconnect it on the plugins page
插件服务商暂时不可用，请稍后重试|The plugin provider is temporarily unavailable. Please try again later
无法读取插件凭据，请在插件页重新连接|The plugin credentials could not be read. Reconnect it on the plugins page
CSDN 存草稿响应缺少文章信息|The CSDN draft response is missing article information
掘金草稿标识无效|Invalid Juejin draft identifier
服务目录暂不可用|Service catalogue temporarily unavailable
Bee-SMS 不支持该服务，请刷新服务列表后重新选择|Bee-SMS does not support this service. Refresh the service list and choose another.
接码参数不正确|Invalid SMS activation parameters
暂无可用号码|No phone numbers are currently available
短信接码服务暂不可用|The SMS activation service is temporarily unavailable
短信接码服务尚未配置|The SMS activation service is not configured
接码账号已被供应商限制|The SMS provider has restricted this account
接码已收到验证码，无法取消|A verification code has already been received; this activation cannot be cancelled
接码记录不存在|SMS activation not found
短信接码服务余额不足|The SMS activation service has insufficient balance
接码请求过于频繁，请稍后再试|Too many SMS activation requests. Please try again later
账号创建失败，请重试|Account creation failed. Please try again.
接码积分参数错误|Invalid SMS billing parameters
账户积分服务暂不可用，请使用原请求编号重试|Points service unavailable. Retry with the same request ID.
账户积分不足|Insufficient account points
接码可用积分不足，新人注册赠送积分不可用于接码，请充值或开通订阅|Insufficient SMS points. Welcome bonus points cannot be used for SMS; please recharge or subscribe
请求编号已用于其他订单|This request ID belongs to another order.
接码请求已处理或正在核对|This SMS request has been processed or is under review.
接码请求正在处理|This SMS request is being processed.
接码账单状态已变化|The SMS billing status has changed.
接码价格无效|Invalid SMS price
请提供唯一请求编号 requestId|Provide a unique requestId.
上游结果待核对，请勿重复下单|Provider confirmation pending. Do not place another order.
请提供单号美元价格上限 maxPrice|Provide maxPrice in USD per number.
订单数量待核对|Order quantity pending review
上游订单价格或币种待核对|Provider price or currency pending review
订单保存异常，请核对账单|Order could not be saved. Check your statement.
订单已取消|Order canceled
订单无法取消|This order cannot be canceled.
订单无法换号|The number cannot be replaced for this order.
未找到对应时长的报价|No price is available for this duration.
订单尚未结束|The order is still active.
订单已结束|The order has ended.
接码账单不匹配|SMS billing details do not match.
短信接码服务未启用|The SMS activation service is disabled
短信接码服务返回了无效响应|The SMS activation service returned an invalid response
Bee 线路未启用|The Bee-SMS route is not enabled
仅管理员可操作|Only administrators can perform this action
该线路不支持换号，请取消后重新购买|This SMS provider does not support changing numbers. Cancel and buy a new number instead
该线路不支持复用号码|This SMS provider does not support reusing a phone number
该线路不支持续租|This SMS provider does not support extending rental duration
该线路不支持重发短信|This SMS provider does not support requesting another SMS
订单已结束，无法继续收码|This activation has ended and can no longer receive SMS messages
订单已过期，请使用复用号码|This activation has expired. Please use Reuse Number instead
尚未收到首条验证码，请等待短信到达|The first verification code has not arrived yet. Please wait for the SMS
该线路不支持指定运营商或号段|This SMS provider does not support operator or prefix filtering
该线路暂不支持租号，请选择普通接码|Long-term rental is not supported on this SMS provider. Please choose a one-time activation
该线路仅支持短信验证码|This SMS provider only supports SMS verification codes
当前号码价格已上涨，请重新查询报价|The current number price has increased. Please refresh the quotes and try again
尚未收到验证码，请取消订单或等待到期|No verification code has been received yet. Cancel the order or wait for it to expire
Bee-SMS 取号满 30 秒后才可取消|Bee-SMS orders can only be canceled 30 seconds after number allocation
该邮箱已被其他账号绑定|This email is already bound to another account
可选模型列表必须是数组|The selectable models list must be an array
可选模型条目格式不正确|Invalid selectable model entry format
AI 对话可选模型最多配置 20 个|At most 20 selectable chat models can be configured
可选模型名称不能为空且不能超过 100 个字符|Selectable model name is required and must be at most 100 characters
可选模型列表中不能包含重复模型|Duplicate model names are not allowed in the selectable models list
第一供应商不存在或已停用|The primary provider does not exist or is disabled
第二供应商不存在或已停用|The secondary provider does not exist or is disabled
AI 对话模型接口风格必须为 RESPONSES 或 CHAT_COMPLETIONS|Chat model API style must be RESPONSES or CHAT_COMPLETIONS
同一模型的第一供应商与第二供应商不能相同|Primary and secondary providers for the same model must be different
模型名称无效|Invalid model name
PPT 指标卡格式无效|Invalid presentation stat format
hero 版式只接受 title、kicker、subtitle 和最多 3 条 bullets 元信息|Hero layouts accept only title, kicker, subtitle and up to 3 bullet lines of meta information
hero 版式最多 3 条 bullets 元信息|Hero layouts allow at most 3 bullet lines of meta information
agenda 版式需要 2 至 6 个 blocks（heading 章节名，body 说明）|Agenda layouts need 2 to 6 blocks (heading as chapter name, body as description)
agenda 版式使用 blocks，不接受 bullets 或 stats|Agenda layouts use blocks and do not accept bullets or stats
stats 版式需要 1 至 4 个 stats（label、value、可选 note）|Stats layouts need 1 to 4 stats (label, value and optional note)
stats 版式使用 stats，不接受 blocks 或 bullets|Stats layouts use stats and do not accept blocks or bullets
compare 版式需要恰好 2 个 blocks（左、右两栏）|Compare layouts need exactly 2 blocks (left and right columns)
compare 版式使用 blocks，不接受 bullets 或 stats|Compare layouts use blocks and do not accept bullets or stats
points 版式需要 2 至 5 个 blocks（heading 要点、body 说明）|Points layouts need 2 to 5 blocks (heading as the point, body as the explanation)
points 版式使用 blocks，不接受 bullets 或 stats|Points layouts use blocks and do not accept bullets or stats
quadrant 版式需要恰好 4 个 blocks（四个象限）|Quadrant layouts need exactly 4 blocks (one per quadrant)
quadrant 版式使用 blocks，不接受 bullets 或 stats|Quadrant layouts use blocks and do not accept bullets or stats
bars 版式需要 chart 且包含 2 至 8 个 points|Bars layouts need a chart with 2 to 8 points
bars 版式使用 chart，不接受 blocks、bullets 或 stats|Bars layouts use chart and do not accept blocks, bullets or stats
section 版式只接受 title、kicker 和 subtitle|Section layouts accept only title, kicker and subtitle
quote 版式只接受 title（引文）、subtitle（出处）和 kicker|Quote layouts accept only title (the quote), subtitle (attribution) and kicker
outro 版式只接受 title、kicker、subtitle 和最多 3 条 bullets 元信息|Outro layouts accept only title, kicker, subtitle and up to 3 bullet lines of meta information
outro 版式最多 3 条 bullets 元信息|Outro layouts allow at most 3 bullet lines of meta information
table 版式的 headers 需要 2 至 6 列|Table layouts need 2 to 6 headers columns
table 版式的 rows 需要 1 至 8 行|Table layouts need 1 to 8 rows
table 版式每行单元格数量必须与 headers 列数一致|Every table row must have as many cells as there are headers
table 版式需要 table（headers 2 至 6 列，rows 1 至 8 行）|Table layouts need a table (2 to 6 header columns, 1 to 8 rows)
table 版式使用 table，不接受 blocks、bullets 或 stats|Table layouts use table and do not accept blocks, bullets or stats
layers 版式需要 2 至 6 个 blocks（heading 层名、body 用顿号分隔模块）|Layers layouts need 2 to 6 blocks (heading as the layer name, body modules separated by commas)
layers 版式使用 blocks，不接受 bullets 或 stats|Layers layouts use blocks and do not accept bullets or stats
网站名称不能为空，且长度不能超过 80 个字符|Site name is required and must be at most 80 characters
网站地址必须是有效的 HTTP 或 HTTPS 链接|Site URL must be a valid HTTP or HTTPS link
网站描述格式不正确|Invalid site description format
网站描述长度不能超过 240 个字符|Site description must be at most 240 characters
分类名称格式不正确|Invalid category name format
分类名称长度不能超过 40 个字符|Category name must be at most 40 characters
图标地址必须是有效的 HTTPS 链接|Icon URL must be a valid HTTPS link
排序值必须是 -99999 到 99999 之间的整数|Sort order must be an integer between -99999 and 99999
启用状态格式不正确|Invalid enabled status
便捷网站数量已达上限（200 条）|Quick links limit reached (200)
该网站地址已存在，请勿重复添加|This site URL already exists. Do not add it again
便捷网站记录不存在|Quick link not found
取号满 2 分钟后才可取消|Orders can only be canceled 2 minutes after number allocation
账单排版服务暂不可用|The statement layout service is temporarily unavailable
模板不存在|The template does not exist
账单预览生成失败，请重试|Failed to generate the statement preview. Please try again
导出格式不正确|Invalid export format
账单工坊下载失败，请重试|Statement download failed. Please try again
账单文件生成失败，积分已退回|Failed to generate the statement file. Points have been refunded
光标主题不存在|The cursor theme does not exist
资源地址必须为无账号密码的 HTTPS 地址|The resource URL must be an HTTPS address without credentials
光标主题不存在或已下架|The cursor theme does not exist or has been delisted
主题 ID 只能使用小写英文、数字、下划线和短横线|The theme ID may only contain lowercase letters, digits, underscores and hyphens
主题状态格式不正确|Invalid theme status format
排序值格式不正确|Invalid sort value format
资源包 SHA-256 必须为 64 位十六进制|The resource package SHA-256 must be 64 hexadecimal characters
版本格式应为 1.0.0|The version format must be 1.0.0
主题已被其他管理员修改，请刷新后重试|The theme was modified by another administrator. Refresh and try again
主题已存在或已被修改，请刷新后重试|The theme already exists or was modified. Refresh and try again
`.trim().split("\n").map(line => {
  const separator = line.indexOf("|");
  return [line.slice(0, separator), line.slice(separator + 1)];
}));
// Document service tool validation notices.
