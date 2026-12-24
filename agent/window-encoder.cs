using System;
using System.Runtime.InteropServices;

sealed class H264Encoder : IDisposable {
    [DllImport("ole32.dll")] static extern int CoCreateInstance(ref Guid cls, IntPtr outer, int flags, ref Guid iid, out IntPtr instance);
    [DllImport("mfplat.dll")] static extern int MFStartup(int version, int flags);
    [DllImport("mfplat.dll")] static extern int MFShutdown();
    [DllImport("mfplat.dll")] static extern int MFCreateMediaType(out IntPtr type);
    [DllImport("mfplat.dll")] static extern int MFCreateSample(out IntPtr sample);
    [DllImport("mfplat.dll")] static extern int MFCreateMemoryBuffer(int length, out IntPtr buffer);
    static void OK(int hr) { if (hr < 0) Marshal.ThrowExceptionForHR(hr); }
    static T Method<T>(IntPtr ptr, int slot) where T : class {
        var fn = Marshal.ReadIntPtr(Marshal.ReadIntPtr(ptr), IntPtr.Size * slot);
        return (T)(object)Marshal.GetDelegateForFunctionPointer(fn, typeof(T));
    }
    delegate int GuidSet(IntPtr p, ref Guid k, ref Guid v);
    delegate int U32(IntPtr p, ref Guid k, int v);
    delegate int U64(IntPtr p, ref Guid k, long v);
    delegate int Msg(IntPtr p, int msg, IntPtr extra);
    delegate int StreamArg(IntPtr p, int stream, IntPtr value, int flags);
    delegate int Available(IntPtr p, int stream, int index, out IntPtr type);
    delegate int GetGuid(IntPtr p, ref Guid key, out Guid value);
    delegate int GetPair(IntPtr p, ref Guid key, out long value);
    [StructLayout(LayoutKind.Sequential)] struct StreamInfo {public int flags, size, alignment;}
    delegate int GetInfo(IntPtr p, int stream, out StreamInfo info);
    delegate int Contiguous(IntPtr p, out IntPtr buffer);
    delegate int Lock(IntPtr p, out IntPtr data, out int capacity, out int used);
    delegate int Unlock(IntPtr p);
    delegate int SetSize(IntPtr p, int len);
    delegate int SetTime(IntPtr p, long value);
    delegate int Add(IntPtr p, IntPtr buf);
    [StructLayout(LayoutKind.Sequential)] struct Output {public int id; public IntPtr sample; public int flags; public IntPtr events;}
    delegate int Read(IntPtr p, int flags, int count, ref Output output, out int status);
    [StructLayout(LayoutKind.Explicit, Size = 24)] struct Variant {[FieldOffset(0)]public short type;[FieldOffset(8)]public int value;}
    delegate int SetCodec(IntPtr p, ref Guid key, ref Variant value);
    static void Put(IntPtr p, string key, int val) {
        var k = new Guid(key);
        OK(Method<U32>(p, 21)(p, ref k, val));
    }
    static void Pair(IntPtr p, string key, int hi, int lo) {
        var k = new Guid(key);
        OK(Method<U64>(p, 22)(p, ref k, ((long)hi << 32) | (uint)lo));
    }
    static void Id(IntPtr p, string key, string val) {
        var k = new Guid(key);
        var v = new Guid(val);
        OK(Method<GuidSet>(p, 24)(p, ref k, ref v));
    }

    const string MediaGuid = "-0000-0010-8000-00aa00389b71";
    const string Video = "73646976" + MediaGuid, H264 = "34363248" + MediaGuid, NV12 = "3231564e" + MediaGuid;
    const string LowLatency = "9c27891a-ed7a-40e1-88e8-b22727a024ee";
    const string GopSize = "95f31b26-95a4-41aa-9303-246a7fc6eef1";
    const string ForceKeyFrame = "398c1b98-8353-475a-9ef2-8f265d260345";
    const string QualityVsSpeed = "98332df8-03cd-476b-89fa-3f9e442dec9f";
    const int GetOutputStreamInfo = 7, GetOutputAvailableType = 14, SetInputType = 15, SetOutputType = 16;
    const int ProcessMessage = 23, ProcessInput = 24, ProcessOutput = 25;
    const int NeedMoreInput = unchecked((int)0xc00d6d72), StreamChange = unchecked((int)0xc00d6d61);
    const int NotAccepting = unchecked((int)0xc00d36b5);
    IntPtr encoder, codec;
    readonly int w, h, fps, bitrate;
    readonly long duration;
    bool started, drained;
    IntPtr outSample, outBuffer; // one output sample, reused, when the encoder does not provide its own
    StreamInfo outputInfo;
    void Config(string name, int val, short type) { OK(TryConfig(name, val, type)); }
    int TryConfig(string name, int val, short type) {
        Guid key = new Guid(name);
        Variant variant = new Variant{type = type, value = val};
        return Method<SetCodec>(codec, 9)(codec, ref key, ref variant);
    }
    void SetMediaType(bool output, IntPtr p) {
        if (p == IntPtr.Zero) OK(MFCreateMediaType(out p));
        try {
            Id(p, "48eba18e-f8c9-4687-bf11-0a74c9f96a8f", Video);
            Id(p, "f7e34c9a-42e8-4714-b74b-cb29d72c35e5", output ? H264 : NV12);
            Pair(p, "1652c33d-d6b2-4012-b834-72030849a37d", w, h);
            Pair(p, "c459a2e8-3d2c-4e44-b132-fee5156c7bb0", fps, 1);
            Pair(p, "c6376a1e-8d0a-4027-be45-6d9a0ad39bb6", 1, 1);
            Put(p, "e2724bb8-e676-4806-b4b2-a8d6efb44ccd", 2);
            if (output) {
                Put(p, "20332624-fb0d-4d9e-bd0d-cbf6786c102e", bitrate);
                Put(p, "ad76a80b-2d5c-4e0b-b375-64e520137036", 66);
            }
            OK(Method<StreamArg>(encoder, output ? SetOutputType : SetInputType)(encoder, 0, p, 0));
        } finally { Marshal.Release(p); }
    }
    void RefreshOutput() {
        OK(Method<GetInfo>(encoder, GetOutputStreamInfo)(encoder, 0, out outputInfo));
    }
    void Renegotiate() {
        var subtype = new Guid("f7e34c9a-42e8-4714-b74b-cb29d72c35e5");
        var size = new Guid("1652c33d-d6b2-4012-b834-72030849a37d");
        for (int i = 0; ; i++) {
            IntPtr type;
            int hr = Method<Available>(encoder, GetOutputAvailableType)(encoder, 0, i, out type);
            if (hr == unchecked((int)0x80004001)) {
                SetMediaType(true, IntPtr.Zero);
                break;
            }
            OK(hr);
            Guid id; long dimensions;
            if (Method<GetGuid>(type, 10)(type, ref subtype, out id) == 0 && id == new Guid(H264) &&
                (Method<GetPair>(type, 8)(type, ref size, out dimensions) != 0 || dimensions == ((long)w << 32 | (uint)h))) {
                SetMediaType(true, type);
                break;
            }
            Marshal.Release(type);
        }
        RefreshOutput();
    }
    void Message(int msg) { OK(Method<Msg>(encoder, ProcessMessage)(encoder, msg, IntPtr.Zero)); }
    public H264Encoder(int width, int height, int fps, int bitrate) {
        w = width; h = height;
        this.fps = fps; this.bitrate = bitrate;
        duration = 10000000 / fps;
        OK(MFStartup(0x20070, 0));
        started = true;
        try {
            var cls = new Guid("6ca50344-051a-4ded-9779-a43305165e35");
            var iid = new Guid("bf94c121-5b05-4e6f-8000-ba598961414d");
            OK(CoCreateInstance(ref cls, IntPtr.Zero, 1, ref iid, out encoder));
            var api = new Guid("901db4c7-31ce-41a2-85dc-8fa0bf41b8da");
            OK(Marshal.QueryInterface(encoder, ref api, out codec));
            Config(LowLatency, -1, 11);
            Config(GopSize, 150, 19);
            // faster encoding for screen content (0 fastest, 100 best); an encoder without the setting keeps its default
            TryConfig(QualityVsSpeed, 33, 19);
            SetMediaType(true, IntPtr.Zero);
            SetMediaType(false, IntPtr.Zero);
            RefreshOutput();
            Message(0x10000000);
            Message(0x10000003);
        } catch { Dispose(); throw; }
    }
    static IntPtr Sample(int n, out IntPtr buffer) {
        IntPtr s; OK(MFCreateSample(out s));
        buffer = IntPtr.Zero;
        try {
            OK(MFCreateMemoryBuffer(n, out buffer));
            OK(Method<Add>(s, 42)(s, buffer));
            return s;
        } catch { Release(ref buffer); Marshal.Release(s); throw; }
    }
    unsafe void Convert(byte[] bgra, IntPtr buffer) {
        IntPtr data; int max, n;
        OK(Method<Lock>(buffer, 3)(buffer, out data, out max, out n));
        byte* y = (byte*)data;
        byte* uv = y + w * h;
        fixed (byte* src = bgra) {
            byte* p = src;
            for (int row = 0; row < h; row++) {
                for (int col = 0; col < w; col++, p += 4) {
                    int b = p[0], g = p[1], r = p[2];
                    *y++ = (byte)(((66*r + 129*g + 25*b + 128) >> 8) + 16);
                    if (((col | row) & 1) == 0) {
                        *uv++ = (byte)(((-38*r - 74*g + 112*b + 128) >> 8) + 128);
                        *uv++ = (byte)(((112*r - 94*g - 18*b + 128) >> 8) + 128);
                    }
                }
            }
        }
        OK(Method<Unlock>(buffer, 4)(buffer));
        OK(Method<SetSize>(buffer, 6)(buffer, w*h*3/2));
    }
    public void Encode(byte[] frame, long ticks, bool key, Action<byte[]> emit) {
        if (frame.Length != w * h * 4) throw new ArgumentException("BGRA dimensions");
        if (drained) {
            Message(0x10000003);
            drained = false;
            key = true;
        }
        if (key) Config(ForceKeyFrame, 1, 19);
        IntPtr input;
        var sample = Sample(w*h*3/2, out input);
        try {
            Convert(frame, input);
            OK(Method<SetTime>(sample, 36)(sample, ticks));
            OK(Method<SetTime>(sample, 38)(sample, duration));
            var write = Method<StreamArg>(encoder, ProcessInput);
            int hr = write(encoder, 0, sample, 0);
            if (hr == NotAccepting) {
                ReadAvailable(emit);
                hr = write(encoder, 0, sample, 0);
            }
            OK(hr);
        } finally { Marshal.Release(input); Marshal.Release(sample); }
        ReadAvailable(emit);
    }
    public void Drain(Action<byte[]> emit) {
        if (drained) return;
        Message(0x10000002);
        Message(1);
        ReadAvailable(emit);
        drained = true;
    }
    static byte[] Bytes(IntPtr sample) {
        IntPtr buffer;
        OK(Method<Contiguous>(sample, 41)(sample, out buffer));
        try {
            IntPtr data; int max, n;
            OK(Method<Lock>(buffer, 3)(buffer, out data, out max, out n));
            try {
                if (n <= 0 || n > max) throw new InvalidOperationException("Empty encoder output");
                byte[] bytes = new byte[n];
                Marshal.Copy(data, bytes, 0, n);
                return bytes;
            } finally { OK(Method<Unlock>(buffer, 4)(buffer)); }
        } finally { Marshal.Release(buffer); }
    }
    void ReadAvailable(Action<byte[]> emit) {
        int stalled = 0;
        for (;;) {
            var output = new Output();
            try {
                if ((outputInfo.flags & 0x100) == 0) {
                    if (outSample == IntPtr.Zero) outSample = Sample(Math.Max(outputInfo.size, Math.Max(1024*1024, w*h*3)), out outBuffer);
                    else OK(Method<SetSize>(outBuffer, 6)(outBuffer, 0));
                    output.sample = outSample;
                }
                int status;
                int hr = Method<Read>(encoder, ProcessOutput)(encoder, 0, 1, ref output, out status);
                if (hr == NeedMoreInput) return;
                if (++stalled > 8) throw new InvalidOperationException("Encoder made no progress");
                if (hr == StreamChange) {
                    Renegotiate();
                    continue;
                }
                OK(hr);
                if ((output.flags & 0x300) == 0x300) continue;
                if (output.sample == IntPtr.Zero) throw new InvalidOperationException("Missing encoder sample");
                emit(Bytes(output.sample));
                stalled = 0;
            } finally {
                Release(ref output.events);
                if (output.sample != outSample) Release(ref output.sample);
            }
        }
    }
    static void Release(ref IntPtr p) {
        if (p == IntPtr.Zero) return;
        var ptr = p;
        p = IntPtr.Zero;
        Marshal.Release(ptr);
    }
    public void Dispose() {
        Release(ref outBuffer);
        Release(ref outSample);
        Release(ref codec);
        Release(ref encoder);
        if (started) { started = false; MFShutdown(); }
    }
}
