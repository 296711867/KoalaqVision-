# KoalaqVision Studio Web UI 指南

Studio Web UI 是内置在 KoalaqVision 中的实时视觉检索工作台（挂载路径 `/web/`），零前端构建依赖，支持直接调用本机摄像头进行连续预测、实时绘制识别框与关键点、一键抓拍入库及底库管理。

## 目录结构

```text
KoalaqVision/
├── app/
│   ├── main.py                  # 完整 FastAPI 后端（挂载 /web/、/api/web/status、/ui/、/docs）
│   └── web/
│       ├── index.html           # 三栏工作台 + 底部可折叠遥测 Dock
│       ├── styles.css           # 蓝钢 / 蓝白 / 玻璃黑三套皮肤样式
│       ├── app.js               # 摄像头控制、连续预测循环、画布叠加与底库管理
│       └── fonts/               # 975 Yuan UI 字体文件（SIL OFL 1.1）
├── run_web.py                   # 自动探测完整后端 / 轻量 OpenCV YuNet+SFace 本地模式启动器
├── start_web.bat                # Windows 一键启动脚本
└── tests/
    └── test_web_server.py       # 后端边界条件自动化测试套件
```

## 快速启动

```powershell
# 方式 1：双击根目录 start_web.bat
# 方式 2：命令行启动
python run_web.py --host 127.0.0.1 --port 10770

# 强制使用本地 OpenCV YuNet + SFace ONNX 模式（无需 Weaviate / InsightFace）
python run_web.py --preview
```

启动后在浏览器访问：`http://127.0.0.1:10770/web/`

> 注意：浏览器仅在 `localhost` / `127.0.0.1` 或 HTTPS 环境下允许访问本地摄像头（`navigator.mediaDevices.getUserMedia`）。

## 主要功能

1. **本地摄像头控制**
   - 自动枚举并支持热插拔切换本地摄像头设备
   - 支持 `480p` / `720p` / `1080p` 分辨率切换、水平镜像、全屏预览与合成截图导出（PNG，含识别框）
   - 监听视频流中断事件与页面关闭事件，自动回收摄像头句柄
2. **开始预测 / 停止预测**
   - 一键启动/停止连续预测（默认 **`极速 (0ms)`** WebSocket 二进制流模式，也支持 `200ms` / `500ms` / `1s` 定时轮询与单次预测）
   - 极速模式下通过 `/ws/predict` 直接传输二进制 JPEG 帧，Canvas 识别框全速重绘、DOM 列表 10Hz 节流，本机 CPU 实测 640×480 端到端吞吐可达 **~98 FPS（仅检测）/ ~40–60 FPS（检测+128D识别）**，可轻松跑满 30 FPS 本地摄像头
   - 支持拖入或选择本地图片进行静态推理测试
   - 内置 `AbortController` + 请求代际校验，停止预测或切换媒体时立刻丢弃过期请求
   - 后端连续异常达到 5 次时自动暂停预测并重新探测服务状态
3. **实时叠加与遥测**
   - 通过 `ResizeObserver` 像素级对齐 `<video>` 与叠加 `<canvas>`，绘制多人脸角标框、5 点关键点及身份置信度标签
   - 底部可折叠遥测 Dock 实时绘制推理延迟曲线与结构化事件日志
4. **抓拍注册与底库管理**
   - 兼容 `face`（人脸）与 `object`（物品）两种模式
   - 支持直接抓取当前摄像头帧或上传图片注册，附带自定义 JSON 元数据校验与底库增删查

## 快捷键

| 快捷键 | 功能 |
| :--- | :--- |
| `Space` | 开始 / 停止连续预测 |
| `C` | 开启 / 关闭本地摄像头 |
| `S` | 执行单次预测 |
| `M` | 切换水平镜像 |

## 自动化测试

```powershell
python tests/test_web_server.py
```

覆盖 `/api/web/status`、`/health`、`/web/` 防缓存头、空图/损坏图 `400`、超 16MB 上传 `413`、参数越界钳制、非法 `person_id`/`custom_data` 校验、路径穿越与中文文件名安全清洗，以及删除不存在目标 `404`。
