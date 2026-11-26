@echo off
chcp 65001 >nul
rem Резерв: если CF-cron не сработал, дёргаем воркер напрямую (дедуп в воркере не даст задвоить)
echo [%date% %time%] evening: >> cron.log
curl --noproxy "*" -s -H "Authorization: Bearer plan-bot-cron-secret-change-me" "https://plan-bot.cooing-system.workers.dev/cron/evening" >> cron.log 2>&1
echo. >> cron.log
