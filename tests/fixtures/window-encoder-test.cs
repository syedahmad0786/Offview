using System;
using System.Runtime.InteropServices;
using System.Collections.Generic;
class Sim {
    [DllImport("mfplat.dll")]
    static extern void Reset(int mode);
    [DllImport("mfplat.dll")]
    static extern int Live();
    [DllImport("mfplat.dll")]
    static extern int Sets();
    static void Check(bool v) {
        if (!v)
            throw new Exception("Assertion failed");
    }
    static void Main() {
        string[] cases = { "delayed output",
                           "query failed",
                           "buffer failed",
                           "set type failed",
                           "transform-provided samples",
                           "repeated changes",
                           "input backpressure" };
        for (int mode = 0; mode < cases.Length; mode++) {
            Reset(mode);
            bool failed = false;
            var got = new List<byte>();
            Action<byte[]> emit = a => got.Add(a[0]);
            try {
                using (var e = new H264Encoder(2, 2, 5, 900000)) {
                    e.Encode(new byte[16], 0, true, emit);
                    Check(got.Count == 0);
                    e.Encode(new byte[16], 1000, false, emit);
                    Check(got.Count == 2 && got[0] == 1 && got[1] == 2 && Sets() == 2);
                    e.Encode(new byte[16], 2000, false, emit);
                    Check(got.Count == 2);
                    e.Drain(emit);
                    Check(got.Count == 3 && got[2] == 3);
                    e.Encode(new byte[16], 3000, false, emit);
                    e.Drain(emit);
                    Check(got.Count == 4 && got[3] == 4);
                    e.Dispose();
                }
            } catch (COMException) {
                failed = true;
            } catch (InvalidOperationException ex) {
                if (mode != 5 || ex.Message != "Encoder made no progress")
                    throw;
                failed = true;
            }
            Console.WriteLine("{0}: outputs={1} sets={2} failed={3} leaks={4}", cases[mode], got.Count, Sets(),
                              failed, Live());
            Check(failed == (mode != 0 && mode != 4 && mode != 6));
            Check(Live() == 0);
        }
    }
}
