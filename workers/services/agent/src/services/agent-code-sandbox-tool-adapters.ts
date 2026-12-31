import { verifyPythonDelivery } from "./agent-delivery-review.js";
import { AgentCodeSandboxError } from "../mappers/http-code-sandbox-mapper.js";
import type { AgentCodeSandboxService, SandboxExecutionOutcome, SandboxUserMessageReader } from "./agent-code-sandbox-service.js";
import type { AgentToolDefinition } from "./agent-tool-registry.js";
import type { AgentTool, AgentToolContext } from "./agent-tool-runtime.js";

export const CODE_SANDBOX_TOOLS: AgentToolDefinition[] = [
  {
    name: "run_python",
    manifest: { produces: ["xlsx", "csv", "tsv", "pdf", "docx", "png", "jpg", "webp", "zip", "json", "txt", "html", "svg"] },
    description:
      "在隔离无网的 Python 代码沙箱中运行脚本，用于精准编辑已有 PDF（含扫描图片 PDF 局部改字并完整保留原排版、红章与签名、PDF 合并/拆分/提取/批注）、生成或精细修改 Excel (.xlsx)/CSV/Word 表格、局部裁剪/合成图片、数据计算与 matplotlib 绘图。"
      + "上传附件用 attachmentIds（最多 5 个），对话消息内直接粘贴的原始表格或文本（无附件时）用 userMessageInputs（latest 或 recent，只读挂载到 SANDBOX_INPUT_DIR 的 user_message_latest.txt 与 user_messages.json，避免在脚本里逐行默写原表），已生成或编辑的图片用 assetIds 直接读取原图，不要下载 URL 或要求重新上传。合计最多 10 个、25 MiB，超限分批。只读挂载到 SANDBOX_INPUT_DIR。"
      + "交付多张成品图片（如排字/裁切后的分集图）时，不要打包成 ZIP，直接每批最多输出 8 张单图到 SANDBOX_OUTPUT_DIR，再用 create_gallery / update_gallery 组合成可交互图集卡片（前端自带按需打包下载）；不要把已有无字原图重复塞进 ZIP。仅当用户明确要求压缩包/ZIP，或交付超过 8 个非图片文件时才打包 ZIP；"
      + "需要你自己肉眼查看定位或自检效果的中间裁剪图/渲染预览图（.png/.jpg/.webp，最多 4 张）写入环境变量 SANDBOX_INSPECT_DIR 目录，系统会在下一步把这些图片注入你的视觉上下文，不会打扰用户；"
      + "需要正式交付给用户下载的成品文件（如 .pdf/.docx/.xlsx/.png/.csv 等）写入环境变量 SANDBOX_OUTPUT_DIR 目录，系统会自动上传并向用户发出文件下载交付卡。"
      + "沙箱预装了 pymupdf (import fitz)、Pillow (PIL)、python-docx、openpyxl、matplotlib、reportlab、numpy、scipy，环境变量 SANDBOX_FONT_SERIF（宋体/衬线中文字体）与 SANDBOX_FONT_SANS（黑体/无衬线中文字体）指向可用中文字体路径。",
    parameters: {
      type: "object",
      properties: {
        code: {
          type: "string",
          minLength: 1,
          maxLength: 60_000,
          description: "Python 3 脚本。每次进程重置。本轮可用 os.environ.get('SANDBOX_WORKSPACE_DIR') 暂存草稿和自检数据（最多16个普通文件共8 MiB，无子目录，约15分钟，先检查是否存在）。只将核对过的成品放入 SANDBOX_OUTPUT_DIR。",
        },
        assetIds: {
          type: "array", maxItems: 10, items: { type: "integer", minimum: 1 },
          description: "按画面顺序传入 image_generate 或 image_edit 结果的 assetId，去重后命名 asset_01_ID.扩展名、asset_02_ID.扩展名。",
        },
        attachmentIds: {
          type: "array",
          maxItems: 5,
          items: { type: "integer", minimum: 1 },
          description: "可选，需要挂载进 SANDBOX_INPUT_DIR 的当前会话真实 attachmentId 列表；绝不猜测 ID",
        },
        userMessageInputs: {
          type: "string",
          enum: ["latest", "recent"],
          description: "可选，当原始表格或数据直接粘贴在用户对话消息中（无附件）时使用：latest 挂载最近一条用户原始消息为 SANDBOX_INPUT_DIR/user_message_latest.txt（若本轮为短追问同时附带 user_messages.json）；recent 挂载当前会话最近最多 6 条用户原始消息为 user_messages.json（数组元素含 turn 与 content）及 user_message_latest.txt",
        },
        purpose: {
          type: "string",
          maxLength: 120,
          description: "简短说明本次运行目的，例如“渲染并裁剪签订日期区域确认坐标”或“局部替换日期为09月30日并导出PDF”",
        },
        turnOutputCount: {
          type: "integer", minimum: 1, maximum: 160,
          description: "分批交付时，本轮用户要求的可下载文件总数，跨批次保持不变。只计算成品；压缩包算一个文件，预览不计。",
        },
        expectedOutputCount: {
          type: "integer", minimum: 1, maximum: 8,
          description: "本次正式交付的文件数，按用户要求预先确定。压缩包算一个文件，不按包内页数计；纯检查时省略。",
        },
        artifactTitle: {
          type: "string",
          maxLength: 60,
          description: "当脚本向 SANDBOX_OUTPUT_DIR 写入正式交付文件时，交付卡显示的标题，例如“合同_签订日期2026年9月30日.pdf”",
        },
        artifactSummary: {
          type: "string",
          maxLength: 240,
          description: "可选，文件交付卡的简短说明",
        },
        timeoutSec: {
          type: "number",
          minimum: 2,
          maximum: 60,
          description: "可选，执行超时秒数，默认 25",
        },
      },
      required: ["code"],
      additionalProperties: false,
    },
  },
];

export const CODE_SANDBOX_INSTRUCTION =
  " When `run_python` is available and the user asks to edit an existing PDF (especially a scanned image PDF where original layout, stamps/seals, and handwritten signatures must be preserved), patch a Word/Excel file in place, crop/annotate images, or run exact data transformations, NEVER claim you cannot modify scanned PDFs or offer a plain re-typeset copy without stamps. Call `run_python` directly without writing a long pre-tool summary of planned edits (avoid repeating the same explanation before and after tool execution). Follow this visual verification workflow: "
  + "(1) Inspect first: each `run_python` starts a fresh process. Reuse checked drafts via SANDBOX_WORKSPACE_DIR when present. First inspect `page.rect` via `fitz` (`pymupdf`). Scanned PDFs (such as CamScanner) often store raw camera pixel dimensions as PDF points (e.g. 2700×3600 pt instead of A4 595×842 pt), so NEVER blindly call `page.get_pixmap(dpi=200)` or `dpi=300` on a full page (which causes OOM `-9`). Instead, scale full-page thumbnails with `zoom = min(2.0, 1600 / max(page.rect.width, page.rect.height))` (`fitz.Matrix(zoom, zoom)`), and render high-detail close-ups using `clip=fitz.Rect(x0, y0, x1, y1)` so the cropped pixmap stays under ~1800 px wide. Save the cropped region into `os.environ['SANDBOX_INSPECT_DIR']` ONLY (do NOT write to `SANDBOX_OUTPUT_DIR` yet) to visually verify exact coordinates, paper background tint, CJK font style (`os.environ['SANDBOX_FONT_SERIF']` vs `os.environ['SANDBOX_FONT_SANS']`), and character spacing. "
  + "(2) Edit & self-verify: in the next `run_python` call, pass the original `attachmentIds` again, sample local surrounding paper pixels (preserve natural scan paper tint rather than harsh `#FFFFFF` when non-white), cover only the exact target glyphs without touching table borders/stamps/signatures, draw the replacement text with matching font size/color/alignment, save BOTH a close-up `clip` crop + bounded full-page thumbnail to `SANDBOX_INSPECT_DIR` AND write the final PDF to `SANDBOX_OUTPUT_DIR`. If your visual check reveals misalignment or border clipping, run `run_python` once more to refine before giving your concise final summary. "
  + "(3) Multi-image delivery & batch audit: when outputting multiple captioned/edited images, write individual final image files (up to 8 per batch) to `SANDBOX_OUTPUT_DIR` and assemble them into an interactive gallery card via `create_gallery` / `update_gallery` (which already provides on-demand ZIP download in the UI). Do NOT pack images into a `.zip` archive or duplicate existing unlettered source images into a ZIP unless the user explicitly asks for a ZIP file. When visually auditing an existing multi-image series (e.g. 20 pages), batch 4–6 frames per `run_python` call into clear inspection boards/crops in `SANDBOX_INSPECT_DIR` rather than running 15+ single-image sandbox calls. "
  + "(4) Tabular data & spreadsheet delivery: when the user uploads a spreadsheet/table attachment (`.xlsx`/`.xls`/`.csv`/`.tsv`) or pastes multi-line structured tabular records in chat and asks to optimize, clean, normalize, repair, or export to Excel/CSV (unless they explicitly ask for text-only advice without file generation), deliver the usable output file directly via `run_python` (`expectedOutputCount: 1`) instead of writing a long methodology report with sample rows. Use `openpyxl` and Python standard library (`csv`, `json`, `re`) for Excel generation—do NOT import `xlsxwriter` or `pandas` (not installed in the sandbox), and never write placeholder strings like `'—'` into numeric-typed or chart-referenced cells. Read uploaded files via `attachmentIds` or pasted conversation data via `userMessageInputs: 'recent'` (or `'latest'`) from `os.environ['SANDBOX_INPUT_DIR']` (`user_messages.json` / `user_message_latest.txt`) so the script parses raw source rows directly rather than retyping records by hand. For summary KPIs, totals, counts, and ratios, prefer standard live Excel formulas (`SUM`, `COUNTA`, `COUNTIF`, `COUNTIFS`, `AVERAGE`, `IF`, `IFERROR`) referencing the detail sheet—avoid Excel-365-only functions (`XLOOKUP`, `UNIQUE`, `FILTER`) that break in older Excel/WPS. In the SAME `run_python` script, verify before finishing: build the workbook/CSV, re-open the saved file with `openpyxl.load_workbook(path, data_only=False)` to assert all expected worksheets, headers, raw cell values, and formula strings exist; independently compute and assert the matching numeric totals in Python (since `openpyxl` does not calculate cached values for newly written formulas, never assert `data_only=True` equals computed results on freshly written formula cells—only use `data_only=True` for non-formula literal cells). Ensure valid record counts match parsed source rows without dropping unnumbered entries (fill missing sequence numbers while keeping every valid record), missing source fields remain blank or `'待补充'` rather than invented values, and detected anomalies are explicitly flagged in an audit/remark column without silent data loss; print the verified counts to `stdout` and raise `AssertionError` if any check fails. After the download card is verified, keep the final reply concise (under ~500 characters) summarizing verified row counts, flagged anomalies/blanks awaiting user input, and structural improvements.";

type SandboxEventSink = (event: string, data: Record<string, unknown>, options?: { ephemeral?: boolean }) => Promise<void>;

const THROTTLED_SANDBOX_STAGES = new Set([
  "input_progress",
  "sandbox_upload",
  "sandbox_response",
  "sandbox_download",
  "output_progress",
]);
export const SANDBOX_STAGE_PERSIST_INTERVAL_MS = 1_500;

/** Adapts run_python with durable tool lifecycle events, artifact promotion, and ephemeral visual feedback hooks. */
export function createCodeSandboxTools(
  sandboxService: AgentCodeSandboxService,
  userId: number,
  conversationId: number,
  runVersion: number,
  emit: SandboxEventSink,
  onOutcome: (outcome: SandboxExecutionOutcome) => Promise<void>,
  claimUpload?: (invocationId:string)=>Promise<boolean>,
  readUserMessages?: SandboxUserMessageReader,
  fileGoal?: () => import("./agent-file-goal.js").FileGoal | undefined,
): Map<string, AgentTool> {
  return new Map(CODE_SANDBOX_TOOLS.map((definition) => [definition.name, {
    definition: () => ({ ...definition, readOnly: false, idleTimeoutMs: 120_000, timeoutMs: 15 * 60_000 }),
    async execute(context: AgentToolContext, args: Record<string, unknown>) {
      const identity = { tool: definition.name, invocationId: context.invocationId };
      const started = Date.now();
      let since = started, previous = "validate", lastPersistedAt = -SANDBOX_STAGE_PERSIST_INTERVAL_MS;
      const stage = async (name: string, metrics: Record<string, number | boolean> = {}) => {
        if (name !== "aborted" && name !== "failed") context.reportProgress?.();
        const now = Date.now();
        const data = { ...identity, stage: name, previous, previousMs: now - since, elapsedMs: now - started, metrics };
        previous = name;
        since = now;
        const ephemeral = THROTTLED_SANDBOX_STAGES.has(name) && now - lastPersistedAt < SANDBOX_STAGE_PERSIST_INTERVAL_MS;
        if (!ephemeral) lastPersistedAt = now;
        try { await emit("tool_stage", data, ephemeral ? { ephemeral: true } : undefined); }
        catch { console.warn("agent.stage_unavailable", { ...identity, stage: name }); }
      };
      const startedAt = new Date().toISOString();
      await emit("tool_start", {
        ...identity,
        phase: "start",
        startedAt,
        args: {
          ...(typeof args.purpose === "string" && args.purpose.trim() ? { purpose: args.purpose.trim().slice(0, 120) } : {}),
          ...(Array.isArray(args.attachmentIds) ? { attachmentIds: args.attachmentIds.slice(0, 5) } : {}),
          ...(typeof args.userMessageInputs === "string" ? { userMessageInputs: args.userMessageInputs } : {}),
        },
      });
      let savingDelivery = false;
      try {
        const outcome = await sandboxService.execute(
          userId,
          conversationId,
          runVersion,
          context.invocationId,
          args,
          context.signal,
          stage,
          claimUpload ? () => claimUpload(context.invocationId) : undefined,
          readUserMessages,
          fileGoal?.(),
        );
        context.signal.throwIfAborted();
        const verification = verifyPythonDelivery(args, outcome);
        const durableResult = {
          ...verification,
          ok: outcome.ok && !verification.partial,
          ...(outcome.interruptedUpload ? {
            errorCode: "OUTPUT_UPLOAD_FAILED", retryable:false, failedPosition:outcome.interruptedUpload.failedPosition,
            error: "处理结果上传失败，请核对附件记录后再重试",
          } : {}),
          exitCode: outcome.exitCode,
          timedOut: outcome.timedOut,
          durationMs: outcome.durationMs,
          mountedInputs: outcome.mountedInputs,
          stdout: outcome.stdout,
          stderr: outcome.stderr,
          inspectedImageCount: outcome.inspectedImageCount,
          inspectedImages: outcome.inspectedImages,
          deliveredFiles: outcome.deliveredFiles,
          ...(outcome.artifact ? { fileCount: outcome.artifact.files.length, artifact: outcome.artifact } : {}),
          hint: outcome.interruptedUpload ? "已保存部分附件。不要重新执行脚本或重复上传，先核对失败位置的回执。" : verification.partial ? (outcome.ok ? "" : outcome.hint + " ") + "交付数量或附件回执不完整。保留已保存文件，仅补齐缺失项，不要宣称全部完成。"
            : outcome.deliveredFiles.length || outcome.inspectedImages.length ? outcome.hint
            : `${outcome.hint} 本次未交付文件。如需处理生成图片，用 assetIds 挂载素材，不要在沙箱联网下载；大批图片请分批处理。`,
        };
        savingDelivery = outcome.deliveredFiles.length > 0;
        if (savingDelivery || Boolean(outcome.artifact)) await stage("save_delivery");
        await onOutcome(outcome);
        await stage("record_result");
        await emit("tool_result", { ...identity, result: durableResult });
        await stage("adapter_complete", { scriptOk: outcome.ok, files: outcome.deliveredFiles.length });
        return {
          ok: true,
          data: durableResult,
          answer: verification.partial ? "文件交付回执不完整。" : outcome.artifact
            ? `已通过 Python 沙箱完成处理并生成 ${outcome.artifact.files.length} 个文件。`
            : "本次 Python 执行未交付文件。",
        };
      } catch (error) {
        const cancelled = context.signal.aborted;
        await stage(cancelled ? "aborted" : "failed");
        const failure = savingDelivery
          ? new AgentCodeSandboxError("DELIVERY_UNCONFIRMED", "文件已上传，但交付记录未确认，请先核对附件", 502, false)
          : error instanceof AgentCodeSandboxError
          ? error
          : new AgentCodeSandboxError("SANDBOX_EXECUTION_FAILED", "代码沙箱暂不可用，请稍后重试", 502, true);
        await emit("tool_error", {
          ...identity,
          error: cancelled ? "已停止代码沙箱执行" : failure.message,
          errorCode: cancelled ? "SANDBOX_CANCELLED" : failure.code,
        });
        if (cancelled) context.signal.throwIfAborted();
        const failedData = {
          ok: false,
          error: failure.message,
          ...(savingDelivery || failure.code === "DELIVERY_UNCONFIRMED" ? { outcomeUnknown: true } : {}),
          retryable: failure.retryable,
          errorCode: failure.code,
          ...(["OUTPUT_FORMAT_REJECTED", "OUTPUT_UPLOAD_FAILED"].includes(failure.code) ? { deliveryRequired:true, deliveredFiles:[] } : {}),
          hint: savingDelivery ? failure.message : failure.code === "ASSET_READ_FAILED" ? "Original image transfer failed before script execution. This does not prove missing assets. Do not request re-upload, ZIP, regeneration or changes to code. Preserve asset IDs and report the service failure if recovery is exhausted." : failure.code === "OUTPUT_FORMAT_REJECTED" ? "存储服务拒绝此格式，文件未交付。不要重复相同格式，改用用户允许的其他文件形式或明确说明限制。" : failure.code === "SANDBOX_STORAGE_FULL" ? "沙箱临时空间不足，不要重复调用 run_python，也不要要求用户重新上传。" : (failure.code === "SANDBOX_TRANSFER_TIMEOUT" || failure.code === "OUTPUT_UPLOAD_FAILED") ? failure.message : "沙箱调用失败：请检查 attachmentIds 是否来自当前会话真实附件、代码长度是否超限，或换用其他方式处理。",
        };
        await emit("tool_result", { ...identity, result: failedData });
        return {
          ok: false,
          retryable: failure.retryable,
          errorCode: failure.code,
          data: failedData,
        };
      }
    },
  } satisfies AgentTool]));
}
