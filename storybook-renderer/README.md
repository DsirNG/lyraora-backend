# Storybook 视频渲染

Agent 生成短片脚本，渲染器按每句旁白的实际时长制作 1280 × 720、24 fps 的 H.264 / AAC 视频，返回单个 MP4。字幕烧录在画面中。动画使用固定角色和程序绘制的场景。支持 fox、rabbit、cat 和 lake、hill、forest。整条片子最多 95 秒，单次成片不得超过 20 MiB。每个进程一次处理一个任务。

## 本地联调

使用 Python 3.12 和带 libx264 的 FFmpeg。Windows 使用系统 SAPI 的普通话及美式英语语音、微软雅黑。Linux 使用 espeak-ng 与 fonts-noto-cjk。可通过 STORYBOOK_FONT 指定字体。

在当前目录执行以下命令。

```sh
python -m pip install -r requirements.txt
python -m unittest test_server
python film.py sample.json sample.mp4
cd ../workers
pnpm dev --storybook
```

最后一条命令会启动本地渲染器和 Workers，自动生成一次性内部服务令牌。Agent 仍需正常的模型和附件存储配置。启动前端后，在对话框输入主题并点击 Storybook。浏览器默认静音自动播放，可以通过视频控件打开声音。修改时使用最近作品的 base 和变化的镜头重新渲染。

## 部署

使用本目录 Dockerfile 构建镜像，在内部 TLS 代理后运行。为渲染容器和 Agent Worker 配置相同的 STORYBOOK_SERVICE_TOKEN 密钥。Worker 的 STORYBOOK_SERVICE_URL 指向 HTTPS 服务根地址，不带路径或尾斜杠。保留 Content-Length，允许 150 秒请求超时，确保 agent.attachment 存储策略允许 video/mp4。仅允许 Agent 访问内部 POST /v1/movie。不要将令牌写入仓库、前端或日志。

输入是纯 JSON，格式参见 sample.json。请求体上限 16 KiB。渲染器不访问用户 URL。影片经 Agent 现有附件服务写入私有存储，对话仅保存脚本、文件元数据和附件 ID。未配置渲染器时会明确返回失败。
