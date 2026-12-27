@echo off
chcp 65001 >nul
cd /d "%~dp0"

echo ==============================================================
echo   鲜东北方案 3 · 跳过浏览器下载，仅重新解析并发布
echo ==============================================================
echo.

node run_daily.mjs --skip-download %*
if errorlevel 1 (
  echo [失败] 请检查上方日志。
  pause
  exit /b 1
)
echo [完成] 已重新解析并发布！
pause
