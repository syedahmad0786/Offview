using System;
using System.Collections.Generic;
// Driven by tests/window-origin.test.js (mono): which browser the helper serves and which of its windows it films,
// over simulated process trees and window lists. Prints one line per case: "<case> <result>".
class OriginTest {
    static Dictionary<int, WindowOrigin.Proc> procs;
    static WindowOrigin.Proc Get(int pid) { WindowOrigin.Proc p; return procs.TryGetValue(pid, out p) ? p : null; }
    static void Tree(params object[] chain) {
        procs = new Dictionary<int, WindowOrigin.Proc>();
        for (int i = 0; i < chain.Length; i += 3)
            procs[(int)chain[i]] = new WindowOrigin.Proc { Pid = (int)chain[i], Name = (string)chain[i + 1], Created = (long)chain[i + 2],
                Parent = i + 3 < chain.Length ? (int)chain[i + 3] : 0 };
    }
    static void Origin(string name) {
        string code;
        var p = WindowOrigin.Caller(10, Get, out code);
        Console.WriteLine(name + " " + (code ?? "ok") + " " + (p == null ? 0 : p.Pid));
    }
    static WindowOrigin.Window W(long hwnd, int pid, bool bounds) {
        return new WindowOrigin.Window { Hwnd = hwnd, Pid = pid, Class = "Chrome_WidgetWin_1", Visible = true, Bounds = bounds };
    }
    static void Pick(string name, int owner, long pin, params WindowOrigin.Window[] list) {
        WindowOrigin.Window chosen;
        var code = WindowOrigin.Pick(list, owner, pin, out chosen);
        Console.WriteLine(name + " " + (code ?? "ok") + " " + (chosen == null ? 0 : chosen.Hwnd));
    }
    static void Main() {
        Tree(10, "offview-window", 50L, 11, "node", 40L, 12, "offview-host", 30L, 13, "cmd", 20L, 14, "Aside", 10L);
        Origin("aside_via_cmd");
        Tree(10, "offview-window", 50L, 11, "node", 40L, 12, "offview-host", 30L, 14, "Aside", 10L);
        Origin("aside_direct");
        Tree(10, "offview-window", 50L, 11, "node", 40L, 12, "offview-host", 30L, 13, "cmd", 20L, 15, "chrome", 10L);
        Origin("chrome");
        Tree(10, "offview-window", 50L, 11, "node", 40L, 12, "offview-host", 30L, 16, "msedge", 10L);
        Origin("edge");
        Tree(10, "offview-window", 50L, 11, "node", 40L, 12, "offview-host", 30L, 13, "cmd", 20L, 14, "Aside", 25L);
        Origin("reused_pid");
        Tree(10, "offview-window", 50L, 11, "node", 40L, 12, "offview-host", 30L);
        Origin("parent_gone");
        Tree(10, "offview-window", 50L, 11, "powershell", 40L, 14, "Aside", 10L);
        Origin("terminal");
        Tree(10, "offview-window", 50L, 11, "node", 40L, 12, "offview-host", 30L, 13, "cmd", 20L, 17, "cmd", 15L, 14, "Aside", 10L);
        Origin("two_cmd");

        Pick("browsers_equal_bounds", 14, 0, W(100, 15, true), W(200, 16, true), W(300, 14, true));
        Pick("separate_aside_processes", 14, 0, W(400, 18, true), W(300, 14, true));
        Pick("other_aside_process_only", 14, 0, W(400, 18, true));
        Pick("two_equal_windows", 14, 0, W(300, 14, true), W(301, 14, true));
        Pick("two_equal_windows_pinned", 14, 301, W(300, 14, true), W(301, 14, true));
        Pick("three_widgets", 14, 0, W(300, 14, true), W(301, 14, true), W(302, 14, true));
        Pick("three_unknown_pin", 14, 999, W(300, 14, true), W(301, 14, true), W(302, 14, true));
        Pick("three_verified", 14, 301, W(300, 14, true), W(301, 14, true), W(302, 14, true));
        Pick("pinned_window_moved", 14, 301, W(300, 14, true), W(301, 14, false));
        var minimized = W(300, 14, false); minimized.Iconic = true;
        Pick("minimized", 14, 0, minimized);
        Pick("restored", 14, 0, W(300, 14, true));
        Pick("moved_before_lookup", 14, 0, W(300, 14, false));
        Pick("closed", 14, 0);
        var app = W(302, 14, true); app.Owned = true;
        var cloaked = W(303, 14, true); cloaked.Cloaked = true;
        var hidden = W(304, 14, true); hidden.Visible = false;
        var other = W(305, 14, true); other.Class = "Intermediate D3D Window";
        Pick("excluded_kinds", 14, 0, app, cloaked, hidden, other, W(300, 14, true));
    }
}
