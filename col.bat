@echo off
call dr.bat "%~dp0lsearch.ts" --db "%OneDriveConsumer%\fun\novel\col.db" %*
exit /b %errorlevel%
