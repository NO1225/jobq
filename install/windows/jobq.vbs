' jobq.vbs <cmd file>: runs it with no window (a logon task's action).
CreateObject("WScript.Shell").Run "cmd /c """ & WScript.Arguments(0) & """", 0, False
