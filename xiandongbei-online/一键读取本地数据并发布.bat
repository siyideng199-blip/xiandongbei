@echo off
chcp 65001 >nul
cd /d "%~dp0"

set "WORKBUDDY_DIR=D:\软件\workbuddy\WorkBuddy工作文件\2026-11-06-21-01-47（数据看板）\品牌经营日看板"

echo =====================================================
echo   鲜东北在线看板 · 读取本地 WorkBuddy 数据并发布上线
echo =====================================================
echo 本地数据源: %WORKBUDDY_DIR%
echo.

node scripts\sync_data.js --local "%WORKBUDDY_DIR%" --out-html index.html --push
if errorlevel 1 (
  echo.
  echo [失败] 请检查上面报错信息（确认已安装 Node.js 且路径正确）。
  pause
  exit /b 1
)

echo.
echo [完成] 线上看板数据已更新！
pause
