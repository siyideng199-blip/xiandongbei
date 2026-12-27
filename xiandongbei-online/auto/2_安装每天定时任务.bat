@echo off
chcp 65001 >nul
cd /d "%~dp0"

set "TASK_NAME=XiandongbeiOption3Daily"
set "RUN_TIME=09:30"
set "CMD=cmd /c \"cd /d \"%~dp0\" && node run_daily.mjs >> daily_task.log 2>&1\""

echo 正在注册 Windows 每天定时任务（默认 %RUN_TIME% 执行方案 3 全自动同步）...
schtasks /Create /TN "%TASK_NAME%" /TR %CMD% /SC DAILY /ST %RUN_TIME% /F
if errorlevel 1 (
  echo [失败] 请右键「以管理员身份运行」本文件。
) else (
  echo [成功] 已创建每日 %RUN_TIME% 自动任务：%TASK_NAME%
  echo 日志位置：%~dp0daily_task.log
)
pause
