@echo off
chcp 65001 >nul
cd /d "%~dp0"

echo ==============================================================
echo   鲜东北方案 3 · 立即执行每日全自动下载 + 解析 + 免Git发布
echo ==============================================================
echo.

node run_daily.mjs %*
if errorlevel 1 (
  echo.
  echo [提示] 执行过程中遇到异常，请查看 workRootDir\daily-YYYYMMDD\ 下日志与简报。
  pause
  exit /b 1
)

echo.
echo [完成] 全部步骤已执行完毕，请查看 daily-YYYYMMDD\每日下载与同步简报.md
pause
