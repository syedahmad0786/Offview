using System;
using System.ComponentModel;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;

internal static partial class Launcher {
    private const uint NoConsole = 0x08000000;
    private const uint UseStdHandles = 0x100;
    private const uint DuplicateSameAccess = 2;
    private static readonly IntPtr InvalidHandle = new IntPtr(-1);

    [StructLayout(LayoutKind.Sequential)]
    private struct StartupInfo {
        public uint Size;
        public IntPtr Reserved, Desktop, Title;
        public uint X, Y, Width, Height, Columns, Rows, Fill, Flags;
        public ushort Show, ReservedBytes;
        public IntPtr ReservedData, Input, Output, Error;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct ProcessInfo {
        public IntPtr Process, Thread;
        public uint ProcessId, ThreadId;
    }

    [DllImport("kernel32.dll")]
    private static extern IntPtr GetStdHandle(int kind);
    [DllImport("kernel32.dll")]
    private static extern IntPtr GetCurrentProcess();
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool DuplicateHandle(IntPtr sourceProcess, IntPtr source, IntPtr targetProcess,
        out IntPtr target, uint access, bool inherit, uint options);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern IntPtr CreateFile(string name, uint access, uint share, IntPtr security,
        uint creation, uint flags, IntPtr template);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern bool CreateProcess(string app, StringBuilder cmd, IntPtr processSecurity,
        IntPtr threadSecurity, bool inherit, uint flags, IntPtr env, string cwd,
        ref StartupInfo startup, out ProcessInfo process);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern uint WaitForSingleObject(IntPtr handle, uint timeout);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool GetExitCodeProcess(IntPtr process, out uint code);
    [DllImport("kernel32.dll")]
    private static extern bool CloseHandle(IntPtr handle);

    private static void Close(IntPtr handle) {
        if (handle != IntPtr.Zero && handle != InvalidHandle) CloseHandle(handle);
    }

    private static IntPtr InheritableStdHandle(int kind, uint access) {
        IntPtr original = GetStdHandle(kind);
        bool missing = original == IntPtr.Zero || original == InvalidHandle;
        if (missing) {
            original = CreateFile("NUL", access, 3, IntPtr.Zero, 3, 0, IntPtr.Zero);
            if (original == InvalidHandle) throw new Win32Exception();
        }
        try {
            IntPtr current = GetCurrentProcess();
            IntPtr copy;
            if (!DuplicateHandle(current, original, current, out copy, 0, true, DuplicateSameAccess))
                throw new Win32Exception();
            return copy;
        } finally {
            if (missing) Close(original);
        }
    }

    private static string Quote(string arg) {
        var quoted = new StringBuilder("\"");
        int slashes = 0;
        foreach (char c in arg) {
            if (c == '\\') {
                slashes++;
                continue;
            }
            quoted.Append('\\', c == '"' ? 2 * slashes + 1 : slashes);
            quoted.Append(c);
            slashes = 0;
        }
        return quoted.Append('\\', 2 * slashes).Append('"').ToString();
    }

    private static int Main(string[] args) {
        var startup = new StartupInfo { Size = (uint)Marshal.SizeOf(typeof(StartupInfo)), Flags = UseStdHandles };
        var child = new ProcessInfo();
        try {
            string script;
            switch (Path.GetFileNameWithoutExtension(typeof(Launcher).Assembly.Location).ToLowerInvariant()) {
                case "offview-host": script = HostScript; break;
                case "offview-mcp": script = McpScript; break;
                case "offview": script = CliScript; break;
                default: throw new InvalidOperationException("Unknown Offview launcher name");
            }
            if (AgentDirectory.Length != 0) Environment.SetEnvironmentVariable("OFFVIEW_AGENT_DIR", AgentDirectory);
            startup.Input = InheritableStdHandle(-10, 0x80000000);
            startup.Output = InheritableStdHandle(-11, 0x40000000);
            startup.Error = InheritableStdHandle(-12, 0x40000000);
            var cmd = new StringBuilder(Quote(NodePath)).Append(' ').Append(Quote(script));
            foreach (string arg in args) cmd.Append(' ').Append(Quote(arg));
            if (!CreateProcess(NodePath, cmd, IntPtr.Zero, IntPtr.Zero, true, NoConsole,
                IntPtr.Zero, null, ref startup, out child)) throw new Win32Exception();
            uint code;
            if (WaitForSingleObject(child.Process, uint.MaxValue) != 0 || !GetExitCodeProcess(child.Process, out code))
                throw new Win32Exception();
            return unchecked((int)code);
        } catch (Exception error) {
            Console.Error.WriteLine("Offview launcher: " + error.Message);
            return 1;
        } finally {
            Close(startup.Input);
            Close(startup.Output);
            Close(startup.Error);
            Close(child.Thread);
            Close(child.Process);
        }
    }
}
