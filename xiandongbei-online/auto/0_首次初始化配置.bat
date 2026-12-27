@echo off
chcp 65001 >nul
cd /d "%~dp0"

echo ==============================================================
echo   鲜东北方案 3 · 首次初始化配置（免 Git / 零第三方依赖）
echo ==============================================================
echo.

where node >nul 2>&1
if errorlevel 1 (
  echo [提示] 未检测到 Node.js，请先安装 Node.js 22+: https://nodejs.org/
  pause
  exit /b 1
)
where python >nul 2>&1
if errorlevel 1 (
  echo [提示] 未检测到 Python 3，请先安装 Python 3 并勾选 Add to PATH
  pause
  exit /b 1
)

if not exist "config.json" (
  copy /Y "config.example.json" "config.json" >nul
  echo [完成] 已生成 config.json（可按需修改 ego 路径或工作目录）
) else (
  echo [保留] 已存在 config.json
)

if exist ".env.local" (
  echo [提示] 已存在 .env.local，如需更新 GitHub Token 可手动编辑或删后重跑
) else (
  echo.
  echo 请输入具有 siyideng199-blip/xiandongbei 写入权限的 GitHub Token
  echo （仅保存在本机 auto\.env.local，不会上传或打印）：
  set /p "GH_TOK=GH_API_TOKEN="
  if "%GH_TOK%"=="" (
    echo [跳过] 未输入 Token，可稍后新建 auto\.env.local 写入 GH_API_TOKEN=...
  ) else (
    > ".env.local" echo GH_API_TOKEN=%GH_TOK%
    echo [完成] 已写入 auto\.env.local
  )
)

echo.
echo 下一步：双击「1_立即执行每日全自动同步.bat」做首次实机试跑，
echo         确认无误后双击「2_安装每天定时任务.bat」。
pause
