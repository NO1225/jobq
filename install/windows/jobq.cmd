@echo off
rem jobq @WHAT@: started hidden at logon by its task (jobq.vbs), and again 5 s after it ends. Written by jobq install.
cd /d "@JOBQ_DIR@"
@ENV@:loop
"@NODE@" --no-warnings=ExperimentalWarning @SCRIPT@ >> "@LOG@" 2>&1
ping -n 6 127.0.0.1 > nul
goto loop
