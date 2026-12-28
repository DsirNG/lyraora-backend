# DinQor presentation renderer

Agent 自己策划内容和视觉方向，选择图片、SVG、原生文字和形状。`canvas` 页面在 1280×720 画布上直接描述元素，不必选择固定模板；`palette` 与页面 `background` 可自定义。旧版式仍可读取已有任务。

## 生成链路

1. Agent 按需调用 `prepare_presentation_image` 生成并完整保存素材，再使用实际返回的 `assetId`；用户上传图片使用 `attachmentId`。工具正常返回后 Agent 继续制作，不结束对话。
2. Worker 通过素材或附件所属服务校验用户归属，读取有大小与时间限制的图片，去重后把字节传给渲染器。禁止由模型提供任意下载 URL；渲染器不访问网络。
3. `page_scene.py` 统一确定坐标、换行、图片裁切和矢量视口。PNG 与 PPTX 消费同一份 scene，已移除运行中的两套独立排版代码。
4. 文字与基础图形导出为可编辑对象，位图为可替换图片；SVG 经白名单验证后嵌入原始矢量和 PNG 兼容回退。PNG、JPEG、WebP、GIF 均解码为统一静态图片（GIF 使用首帧）。SVG 不接受脚本、网络、外链、foreignObject 或 CSS。
5. 常规导出使用 `POST /v1/render?previews=0`。PPTX 和来源文件上传完毕后任务进入 completed，前端用 JSON 画布展示页面。PDF 导出仍可按需请求 PNG。
6. Agent 用 `get_presentation` 查询版本，可设置 waitMs 等待。视觉审稿开启时，Worker 按需请求当前稿件的临时审稿图。模型核实问题后可逐页修订并再查询。技术校验通过和完成视觉检查分别记录。

文字不再按固定条数裁剪或偷偷转移到备注。安全限制只约束文档大小、元素结构、资源归属与可渲染性。垂直排版允许微小误差（`clamp(6px, fontSize * 0.2, 12px)`），超出容差但缩小至原字号 85%（不低于 8px）内仍能完整排下时自动微调字号并在 `quality.warnings` 记录；仍无法放入时返回 `PPT_TEXT_FIT` 及页码、元素、原字号所需高度，Agent 可扩大容器、调整构图或改写内容。图片与 SVG 失败返回相应错误，不发布假完成结果。

## 运行与测试

```powershell
python -m venv .venv
.venv/Scripts/python -m pip install -r requirements.txt
$env:PPT_RENDERER_TOKEN = '<本地随机服务令牌>'
.venv/Scripts/python -m uvicorn app:app --host 127.0.0.1 --port 8080 --no-access-log
.venv/Scripts/python -m unittest discover -v
.venv/Scripts/python examples/canvas_showcase.py <本地输出目录>
docker build -t dinqor-ppt-renderer .
```

`examples/canvas_showcase.py` 是人工 QA 输入，独立展示六种构图，不是产品运行时模板。回归测试覆盖图片解码、裁切、缺失资源、SVG 安全、文字完整性、备注、可编辑对象及两种模型接口的“素材→创建→查询→查看预览→修改”流程。

容器安装 Noto Sans CJK；本地测量可通过 `PPT_PREVIEW_FONT` 指向匹配字体。用户 PowerPoint 的字体替代仍可能改变视觉，应安装相同字体。原生文本与 SVG 的具体显示由 Office 版本决定，旧版本可使用图片兼容回退。

## 部署

`POST /v1/render` 使用 Bearer 服务认证，最大请求 30 MiB，包含最多 20 MiB 图片与 512 KiB 左右结构数据。Worker 原始文档限制为 512 KiB / 20 页 / 单页 200 元素（技术资源限制，不是内容规划规则）；单图最多 8 MiB。渲染器单进程同时编译一个任务，繁忙返回 429。使用非 root、只读文件系统、受限 /tmp、CPU/内存/进程限制，禁止渲染器主动访问网络。

先发布支持 `previews=review` 的 renderer，再发布 Agent Worker 和 Gateway 的中英文提示。旧渲染器返回的常规 PNG 响应无法作为审稿 JPEG 使用，Worker 此时仅反馈结构检查和未审范围。保留现有 D1、Durable Object、服务绑定、secret 与线上环境变量。沿用 IMAGE_TASKS 和 PRESENTATION_TASKS，无新增数据库迁移。

不要把 health 存活检查当成功能验收：用包含位图、SVG、原生文字的实际多页输入验证预览、PPTX 页数与文件内容，再验证平台普通登录用户的创建、预览、下载和修改。

## Source imagery and direct editing

`search_presentation_images` uses configured Tavily image search; `import_presentation_image` accepts only a candidate from the current turn. Worker downloads enforce public-host/redirect/type/byte limits and `/v1/normalize-image` decodes images in the isolated renderer. Imported assets retain source attribution and are not marked as AI-generated. Search results require Agent identity/licensing review; unsuccessful searches do not justify fabricated logos or product photography. Search is unavailable when the platform search provider is disabled.

Text elements may select Noto Sans CJK SC, Noto Serif CJK SC or Noto Sans Mono CJK SC. Measurement, PNG and native PPTX use the selected family. The web canvas loads matching licensed WOFF2 fonts from the frontend origin; PPTX references names without embedding font binaries.

The frontend displays scene elements directly and supports selection, drag, resize, text/font/color edits, layer ordering, undo/redo and owner-scoped replacement image upload. Save uses the existing expected-version revision API. Individual raster images and SVG illustrations remain image/vector elements; this is not path-level SVG editing or the full PowerPoint feature set. Existing legacy semantic slides retain their image preview and form editor.

The HTTPS reverse proxy must allow authenticated POST to **both** `/v1/render` and `/v1/normalize-image`, with a 30 MiB request limit and a render read timeout of at least 250 seconds. Unmatched paths remain 404. After swapping the renderer container, reload Nginx to refresh its Docker upstream address. The production proxy configuration has a pre-editor backup for rollback.

## 新稿选版与预览复检

Agent 可在 `create_presentation` 或 `revise_presentation_slide` 中使用 `layout=directed`。Worker 在保存前将所选构图编译成 canvas，保留主题、备注、来源和图片引用。单页修订只替换指定页。直接编辑原有 canvas 不触发选版。

数据页先确定读者要看出的关系。Agent 通过 `chart.display` 选择折线 line、纵柱 columns、横向点图 dot、横条 bars 或分区 partition。可用 `chart.emphasis` 列出需要强调的原始标签，例如讲降幅时同时突出两个时刻，空数组表示同等强调。原始标签、数值、口径和顺序保存在 chart 中，选图指令仅在编排时使用。折线用 SVG，标记、数字和文字用可编辑对象。自定义图解可直接使用 canvas。

省略 display 或选择 auto 时，Worker 根据标题、图注、单位和有序时间间隔等线索判断。自动选图空间不足时可回到横条。显式选图无法排下会提示 Agent 调整，避免静默替换。分区图需要完整互斥的构成，百分比之和应为 100%。已识别的非等距时间序列请用纵柱比较，或用 canvas 按时间比例作图。

本地运行 python examples/template_metrics.py <ppt目录> 可以统计 nova、imagetoppt 和 misc 中有显式文本位置与字号的页面。示例目录按模板包来源清单选择，输出为 1280 像素宽度下的描述性统计，无须将素材文件上传，运行时也不读取模板目录。

渲染器对 canvas 的文字下方单独渲染背景，按各行采样。quality.visualIssues 的 page 和 element 从 0 起算。它会建议可提高对比度的颜色，或在不增加行数、原框可容纳时建议较大的正文字号。Worker 估计可见文字重叠和实心图形遮挡。初稿同位置的两个大标题在下方有净空时可尝试分开。字号、对比度和标题修复共享一次候选重渲染，跳过图表与后续版本。仅当问题减少且剩余项没有恶化时采用候选结果。任务 visualReview 中 changed 记录修复页，remaining 记录字号或对比度风险页，collisions 记录疑似重叠或遮挡页，均从 1 起算。复杂构图和语义仍由 Agent 结合预览判断。采样无法替代在目标 Office 版本中的最终检查。

## 视觉策划与实测

高级提案类新稿在主工具调用前使用同一模型网关、额度与计量机制生成视觉简报。模型按需求确定叙事、镜头和材料，配图工具将共享风格与本页画幅结合，可由模型选择是否引用本轮首张素材。主视觉和预览通过所有者校验读取，独立配色和审查走多模态请求。显式指定的配色和主题优先。队列接续时保留本轮风格、首图编号、色板和稿件版本，不在设计状态里保存图片内容或链接。

开启 visualReview 时，普通稿和高级稿均可审图。只对本轮创建或更新、属于本用户和会话的最新已完成版本调用内部 `review-pages`。经鉴权的 `POST /v1/render?previews=review` 按原序渲染临时 JPEG，通常为 960×540，单页不超过 256 KiB，20 页合计不超过 5 MiB。此请求不导出 PPTX，审稿图不上传到附件库。渲染期间产生新版本时丢弃旧结果。

审稿调用沿用模型额度与计量，单轮最多两个版本，每版最多三批，每批最多 8 页、5 MiB。历史 PNG 预览仍限制单张 4 MiB。仅收到有效审稿结果的页面计入已审范围。查询结果事件的 inspection 记录已审页码、总页数和返回的问题数。视觉服务不可用时保留已生成的素材和文稿，交付时应说明未审范围。

每批从 1 重新编号，审稿结束后映射到原稿页码。主模型可直接看到最多两张被标出问题的预览，合计上限 4 MiB。队列只保留稿件和文件编号、版本、覆盖范围、问题页码及重复查询标记，不保存图片或审稿正文。单份新稿完成后允许再查询一次以恢复上下文，随后转入修订或交付。生成新版本后可继续查询渲染进度。多份文稿和版本比较仍可查询。

生图批次全部成功后，队列在下一次排版决策前保存进度。对上一轮未创建文稿的 PPT 任务，单独回复“继续”可沿用本会话已确认的图片，重新从封面取色。只按归属读取素材，不从聊天文字解析图片编号。

多图稿件按素材编号去重后，若估计总量或实际累计读取量超过 12 MiB，Agent 对至少 512 KiB 的图片请求隔离转换。传入 compact 为 true 时，不透明位图可转为高质量 JPEG，透明素材保留 PNG，长边最多 1920 像素。仅使用更小的结果，原始素材不变。单图最多 8 MiB，读取上限 64 MiB，进入渲染的素材合计最多 20 MiB。预览和导出共用裁切后的位图。

参考索引采用可商用目录的统计信息，在 ppt-renderer 下执行 python examples/reference_index.py <ppt目录> ../workers/services/agent/src/services/agent-presentation-reference-index.ts 可重新生成。不包含模板正文或图片，索引更新后需重新构建 Agent。模型根据当前主题参考候选风格，不会训练或改动模型权重。
