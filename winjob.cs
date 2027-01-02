// winjob: a plain Windows run in a Job Object of its own (#159, #165). The worker builds it with csc into
// its home, once per version of this file.
//   winjob run <name> <exe> <arg>  starts "<exe>" "<arg>" suspended, puts it in a new job Local\jobq-<name>,
//                                  resumes it, and stays until nothing of the job runs. The job's name
//                                  lives only while a handle to it is open, so this holds one; the job
//                                  kills what is in it if this holder dies, so a name that is gone
//                                  always means nothing of the run is left. Exit 127: it could not
//                                  start the run (the reason on stderr), as a shell says for a command.
//   winjob cpu <name>              prints the job's CPU seconds (user + kernel, every process it ever
//                                  had) and its live processes. Exit 2: no such job.
//   winjob kill <name>             ends every process of the job, and returns once none is left (#266:
//                                  TerminateJobObject only starts their end, and what they hold
//                                  stays held until each has ended). It prints the pids it waited
//                                  for. Exit 2: no such job.
using System;
using System.Runtime.InteropServices;

static class WinJob {
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)] static extern IntPtr CreateJobObject(IntPtr attrs, string name);
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)] static extern IntPtr OpenJobObject(uint access, bool inherit, string name);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool SetInformationJobObject(IntPtr job, int cls, ref Limits info, int size);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool SetInformationJobObject(IntPtr job, int cls, ref Port info, int size);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool QueryInformationJobObject(IntPtr job, int cls, long[] info, int size, IntPtr ret);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool AssignProcessToJobObject(IntPtr job, IntPtr proc);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool TerminateJobObject(IntPtr job, uint code);
  [DllImport("kernel32.dll", SetLastError = true)] static extern IntPtr CreateIoCompletionPort(IntPtr file, IntPtr port, UIntPtr key, uint threads);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool GetQueuedCompletionStatus(IntPtr port, out uint msg, out UIntPtr key, out IntPtr data, uint ms);
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  static extern bool CreateProcess(string app, string cmd, IntPtr pa, IntPtr ta, bool inherit, uint flags, IntPtr env, string cwd, ref Startup si, out ProcInfo pi);
  [DllImport("kernel32.dll", SetLastError = true)] static extern uint ResumeThread(IntPtr thread);
  [DllImport("kernel32.dll", SetLastError = true)] static extern IntPtr OpenProcess(uint access, bool inherit, uint pid);
  [DllImport("kernel32.dll", SetLastError = true)] static extern uint WaitForSingleObject(IntPtr h, uint ms);

  [StructLayout(LayoutKind.Sequential)] struct Limits { // JOBOBJECT_EXTENDED_LIMIT_INFORMATION
    public long PerProcessUserTimeLimit, PerJobUserTimeLimit; public uint LimitFlags; public UIntPtr MinWs, MaxWs; public uint ActiveProcessLimit;
    public UIntPtr Affinity; public uint PriorityClass, SchedulingClass; public ulong R1, R2, R3, R4, R5, R6; // IO counters
    public UIntPtr ProcessMemoryLimit, JobMemoryLimit, PeakProcessMemoryUsed, PeakJobMemoryUsed;
  }
  [StructLayout(LayoutKind.Sequential)] struct Port { public IntPtr Key, Port_; }
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)] struct Startup {
    public int cb; public string r, desktop, title; public int x, y, w, h, cx, cy, fill, flags; public short show, r2; public IntPtr r3, stdin, stdout, stderr;
  }
  [StructLayout(LayoutKind.Sequential)] struct ProcInfo { public IntPtr proc, thread; public int pid, tid; }

  const uint QUERY = 0x4, TERMINATE = 0x8, KILL_ON_JOB_CLOSE = 0x2000, ACTIVE_PROCESS_ZERO = 4;
  const uint SUSPENDED = 0x4, NO_WINDOW = 0x08000000, SYNCHRONIZE = 0x100000;

  static int Fail(string why, int code = 1) { Console.Error.WriteLine("winjob: " + why + " (error " + Marshal.GetLastWin32Error() + ")"); return code; }
  const int NOT_STARTED = 127;

  // JOBOBJECT_BASIC_ACCOUNTING_INFORMATION as longs: user, kernel (100 ns), this period's user, kernel,
  // page faults | processes ever << 32, live processes | processes terminated << 32.
  static long[] Accounting(IntPtr job) {
    long[] info = new long[6];
    return QueryInformationJobObject(job, 1, info, 48, IntPtr.Zero) ? info : null;
  }

  static int Main(string[] a) {
    if (a.Length == 4 && a[0] == "run") return Run(@"Local\jobq-" + a[1], a[2], a[3]);
    if (a.Length == 2 && (a[0] == "cpu" || a[0] == "kill")) {
      IntPtr job = OpenJobObject(a[0] == "cpu" ? QUERY : TERMINATE | QUERY, false, @"Local\jobq-" + a[1]);
      if (job == IntPtr.Zero) return 2;
      if (a[0] == "kill") return Kill(job);
      long[] info = Accounting(job);
      if (info == null) return Fail("QueryInformationJobObject");
      Console.WriteLine(((info[0] + info[1]) / 1e7).ToString(System.Globalization.CultureInfo.InvariantCulture) + " " + (uint)info[5]);
      return 0;
    }
    Console.Error.WriteLine("usage: winjob run <name> <exe> <arg> | cpu <name> | kill <name>");
    return 64;
  }

  // Every process of the job has ended, its handles closed, so what it held is free (#266). Its exit
  // code is set at once, its handles are closed after; its process object is signalled only then. So
  // its processes are opened first, the job ended, and each waited for.
  static int Kill(IntPtr job) {
    // JOBOBJECT_BASIC_PROCESS_ID_LIST: two DWORDs (assigned, in list: ids[0], in list its high half),
    // then the ids as ULONG_PTRs from byte 8 (ids[1] on). Room for 1024.
    long[] ids = new long[1 + 1024];
    if (!QueryInformationJobObject(job, 3, ids, ids.Length * 8, IntPtr.Zero) && Marshal.GetLastWin32Error() != 234) return Fail("QueryInformationJobObject"); // 234: more than fit
    int n = (int)Math.Min((uint)(ids[0] >> 32), 1024u);
    var procs = new System.Collections.Generic.List<IntPtr>();
    var waited = new System.Collections.Generic.List<string>();
    for (int i = 0; i < n; i++) { IntPtr p = OpenProcess(SYNCHRONIZE, false, (uint)ids[1 + i]); if (p != IntPtr.Zero) { procs.Add(p); waited.Add(((uint)ids[1 + i]).ToString()); } }
    if (!TerminateJobObject(job, 143)) return Fail("TerminateJobObject");
    int until = Environment.TickCount + 25000; // within the worker's 30 s for the whole kill
    foreach (IntPtr p in procs) if (WaitForSingleObject(p, (uint)Math.Max(0, until - Environment.TickCount)) != 0) { Console.Error.WriteLine("winjob: a process of the job has not ended 25 s after its end"); return 1; }
    Console.WriteLine(string.Join(" ", waited)); // the pids it waited for (the tests check the job's first is there)
    return 0;
  }

  static int Run(string name, string exe, string arg) {
    IntPtr job = CreateJobObject(IntPtr.Zero, name);
    if (job == IntPtr.Zero) return Fail("CreateJobObject", NOT_STARTED);
    if (Marshal.GetLastWin32Error() == 183) { Console.Error.WriteLine("winjob: " + name + " is already in use"); return NOT_STARTED; } // ERROR_ALREADY_EXISTS
    Limits l = new Limits { LimitFlags = KILL_ON_JOB_CLOSE };
    if (!SetInformationJobObject(job, 9, ref l, Marshal.SizeOf(l))) return Fail("SetInformationJobObject", NOT_STARTED);
    IntPtr port = CreateIoCompletionPort(new IntPtr(-1), IntPtr.Zero, UIntPtr.Zero, 1);
    Port p = new Port { Key = job, Port_ = port };
    if (port == IntPtr.Zero || !SetInformationJobObject(job, 7, ref p, Marshal.SizeOf(p))) return Fail("the job's completion port", NOT_STARTED);
    // Suspended until it is in the job: nothing it starts can be outside it.
    Startup si = new Startup(); si.cb = Marshal.SizeOf(si);
    ProcInfo pi;
    if (!CreateProcess(exe, "\"" + exe + "\" \"" + arg + "\"", IntPtr.Zero, IntPtr.Zero, false, SUSPENDED | NO_WINDOW, IntPtr.Zero, null, ref si, out pi)) return Fail("CreateProcess " + exe, NOT_STARTED);
    if (!AssignProcessToJobObject(job, pi.proc)) { Fail("AssignProcessToJobObject"); TerminateJobObject(job, 1); return NOT_STARTED; }
    if (ResumeThread(pi.thread) == 0xFFFFFFFF) { Fail("ResumeThread"); TerminateJobObject(job, 1); return NOT_STARTED; }
    // Until nothing of it runs: the port says so, and a check each second catches a message the port
    // dropped (it may, when full), so a holder never outlives its run.
    uint msg; UIntPtr key; IntPtr data;
    for (;;) {
      if (GetQueuedCompletionStatus(port, out msg, out key, out data, 1000)) { if (msg == ACTIVE_PROCESS_ZERO) return 0; continue; }
      if (Marshal.GetLastWin32Error() != 258) return Fail("GetQueuedCompletionStatus"); // WAIT_TIMEOUT
      // A query that fails is asked again next second: this holder's end ends the run (#184).
      long[] info = Accounting(job);
      if (info != null && (uint)info[5] == 0) return 0;
    }
  }
}
