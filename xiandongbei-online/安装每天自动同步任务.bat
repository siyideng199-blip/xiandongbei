@echo off
chcp 65001 >nul
cd /d "%~dp0"

set "TASK_NAME=XiandongbeiDashboardSync"
set "WORKBUDDY_DIR=D:\软件\workbuddy\WorkBuddy工作文件\2026-11-06-21-01-47（数据看板）\品牌经营日看板"
set "SCRIPT_CMD=cmd /c \"cd /d \"%~dp0\" && node scripts\sync_data.js --local \"%WORKBUDDY_DIR%\" --out-html index.html --push >> sync.log 2>&1\""

echo 正在注册 Windows 定时任务（每天 10:45 自动读取本地 WorkBuddy 数据并推送到线上）...
schtasks /Create /TN "%TASK_NAME%" /TR %SCRIPT_CMD% /SC DAILY /ST 10:45 /F

if errorlevel 1 (
  echo [失败] 注册任务失败，请右键「以管理员身份运行」本文件。
) else (
  echo [成功] 已创建每天 10:45 自动同步任务：%TASK_NAME%
  echo 日志输出位置：%~dp0sync.log
)
pause
