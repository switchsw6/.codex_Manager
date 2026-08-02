# .codex_Manager

.codex_Manager 用于浏览、搜索和编辑本机 `~/.codex` 中的配置、文本文件与 JSONL 会话记录。

仓库整合了两个完整版本：

- `python-script`：Python 脚本版，通过默认浏览器使用。
- `windows-exe`：Windows EXE 版，通过 WebView2 独立窗口使用。

两种版本使用同一套核心源码和界面，功能保持一致。仓库中只有本 README；编译完成的 EXE 不提交到 Git，而是上传到 GitHub Releases。

## 功能

- 浏览和编辑 Codex 目录中的文本文件
- JSONL 会话分页表格、类型/角色筛选和全局搜索
- 搜索结果跨页自动定位
- 用户与模型对话时间线
- 中间事件分组收起及逐条展开
- 表格、展开事件和收起事件之间保持记录位置同步
- 原文纯文本显示及 Base64/结构化图片预览
- 左键直接编辑时间线文本
- 右键复制、编辑原始 JSON 或删除整行
- 修改和删除前自动创建备份
- 路径边界检查、原子写入及外部修改冲突检测

## 版本一：Python 脚本版

源码目录：

```text
python-script/
├── app.py
├── start.py
├── requirements.txt
└── static/
```

### 环境要求

- Python 3.10 或更高版本
- Windows、macOS 或 Linux

### 首次安装

```powershell
cd python-script
python -m venv .venv
.venv\Scripts\Activate.ps1
pip install -r requirements.txt
```

### 启动

```powershell
python start.py
```

脚本优先启动 `http://127.0.0.1:8765` 并自动打开默认浏览器；如果端口已占用，会自动选择其他本地端口。按 `Ctrl+C` 停止服务。

macOS 或 Linux 激活虚拟环境时使用：

```bash
source .venv/bin/activate
python start.py
```

## 版本二：Windows EXE 版

源码目录：

```text
windows-exe/
├── app.py
├── desktop.py
├── .codex_Manager.spec
├── build.ps1
├── requirements.txt
├── requirements-build.txt
├── version_info.txt
├── assets/
└── static/
```

发布文件名：

```text
.codex_Manager.exe
```

EXE 版支持 Windows 10/11 64 位，无需安装 Python。双击后直接打开独立管理窗口，不会打开外部浏览器。

Windows 10/11 通常已随 Microsoft Edge 安装 WebView2 Runtime。如果提示缺少 WebView2，请安装微软官方 Evergreen Runtime。

### 本地构建 EXE

在仓库根目录执行：

```powershell
Set-ExecutionPolicy -Scope Process Bypass
.\windows-exe\build.ps1
```

首次构建会在 `windows-exe/.venv-build` 创建隔离环境并安装依赖。输出文件位于：

```text
windows-exe\dist\.codex_Manager.exe
```

构建前，`build.ps1` 会调用根目录的 `sync_sources.ps1`，将脚本版的核心后端和前端文件同步到 EXE 版，避免两个版本功能不一致。

## 指定 Codex 目录

两个版本默认读取当前用户的 `~/.codex`。

脚本版可在启动前设置：

```powershell
$env:CODEX_ROOT = "D:\path\to\.codex"
python start.py
```

EXE 版默认读取 `%USERPROFILE%\.codex`。

## GitHub 发布

源码正常提交到仓库：

```powershell
git add .
git commit -m "Release .codex_Manager"
git push -u origin main
```

### 手动发布 EXE

1. 执行 `.\windows-exe\build.ps1`。
2. 在 GitHub 创建 Release。
3. 上传 `windows-exe\dist\.codex_Manager.exe`。

### 自动发布 EXE

仓库包含 `.github/workflows/windows-release.yml`。推送 `v*` 标签后，GitHub Actions 会自动构建并创建 Release：

```powershell
git tag v1.0.0
git push origin v1.0.0
```

## 仓库结构

```text
.codex_Manager/
├── README.md
├── .gitignore
├── sync_sources.ps1
├── python-script/             # Python 脚本版完整源码
├── windows-exe/               # Windows EXE 版完整源码及构建配置
└── .github/workflows/         # GitHub 自动构建和发布
```

当前版本：`1.0.0`
