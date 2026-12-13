// Loaded by Windows PowerShell. The event loop must not block on UI Automation.
using System;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Threading;

public static class OvertoneTaskbar {
    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    public static extern IntPtr FindWindow(string className, string title);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    public static extern IntPtr FindWindowEx(IntPtr parent, IntPtr child, string className, string title);

    [StructLayout(LayoutKind.Sequential)]
    private struct Rect { public int Left, Top, Right, Bottom; }
    [DllImport("user32.dll")]
    private static extern bool GetWindowRect(IntPtr window, out Rect rectangle);
    [DllImport("user32.dll")]
    private static extern bool IsWindowVisible(IntPtr window);
    [DllImport("user32.dll")]
    private static extern bool IsIconic(IntPtr window);
    [DllImport("user32.dll")]
    private static extern uint GetWindowThreadProcessId(IntPtr window, out uint process);
    [DllImport("user32.dll")]
    private static extern IntPtr GetWindow(IntPtr window, uint command);
    [DllImport("user32.dll")]
    private static extern int GetWindowLongW(IntPtr window, int index);
    [DllImport("dwmapi.dll")]
    private static extern int DwmGetWindowAttribute(IntPtr window, int attribute, out int value, int size);
    [DllImport("user32.dll")]
    private static extern bool SetWindowPos(IntPtr window, IntPtr insertAfter, int x, int y, int width, int height, uint flags);

    [StructLayout(LayoutKind.Sequential)]
    private struct Message {
        public IntPtr Window;
        public uint Id;
        public UIntPtr WParam;
        public IntPtr LParam;
        public uint Time;
        public int X, Y;
        public uint Private;
    }
    private delegate void WinEvent(IntPtr hook, uint type, IntPtr window, int obj, int child, uint thread, uint time);
    [DllImport("user32.dll")]
    private static extern IntPtr SetWinEventHook(uint first, uint last, IntPtr module, WinEvent callback,
        uint process, uint thread, uint flags);
    [DllImport("user32.dll")]
    private static extern bool UnhookWinEvent(IntPtr hook);
    [DllImport("user32.dll")]
    private static extern int GetMessageW(out Message message, IntPtr window, uint first, uint last);
    [DllImport("user32.dll")]
    private static extern IntPtr DispatchMessageW(ref Message message);
    [DllImport("user32.dll")]
    private static extern UIntPtr SetTimer(IntPtr window, UIntPtr id, uint millis, IntPtr callback);
    [DllImport("user32.dll")]
    private static extern bool KillTimer(IntPtr window, UIntPtr id);

    private static IntPtr widget;
    private static uint owner;
    private static readonly WinEvent onEvent = OnEvent;
    private static bool checking;
    private static long lastRaise;
    public static volatile bool Running;

    private static bool Owned() {
        uint pid;
        return widget != IntPtr.Zero && GetWindowThreadProcessId(widget, out pid) != 0 && pid == owner;
    }

    public static bool Covered() {
        Rect area;
        if (!Owned() || !IsWindowVisible(widget) || IsIconic(widget) || !GetWindowRect(widget, out area)) return false;
        if ((GetWindowLongW(widget, -20) & 8) == 0) return true; // GWL_EXSTYLE / WS_EX_TOPMOST
        // Traverse only windows above us. A borderless game can cover the widget
        // even if Explorer is hidden and the taskbar cannot be sampled.
        var above = GetWindow(widget, 3); // GW_HWNDPREV
        for (int i = 0; above != IntPtr.Zero && above != widget && i < 128; i++, above = GetWindow(above, 3)) {
            Rect r;
            int cloaked;
            if (!IsWindowVisible(above) || IsIconic(above) || !GetWindowRect(above, out r) ||
                r.Right <= r.Left || r.Bottom <= r.Top || r.Left >= area.Right || r.Right <= area.Left ||
                r.Top >= area.Bottom || r.Bottom <= area.Top) continue;
            if (DwmGetWindowAttribute(above, 14, out cloaked, 4) == 0 && cloaked != 0) continue;
            return true;
        }
        return false;
    }

    private static void Check() {
        if (checking || Stopwatch.GetTimestamp() - lastRaise < Stopwatch.Frequency / 60) return;
        checking = true;
        try {
            if (!Covered() || !Owned()) return;
            lastRaise = Stopwatch.GetTimestamp();
            // TOPMOST, async, no move/resize/activation/owner change/show.
            SetWindowPos(widget, new IntPtr(-1), 0, 0, 0, 0, 0x4613);
        } finally { checking = false; }
    }

    private static void OnEvent(IntPtr hook, uint type, IntPtr window, int obj, int child, uint thread, uint time) {
        if (obj == 0 && child == 0 && window != widget) Check();
    }

    private static void Watch() {
        // Out-of-context foreground and window reorder events arrive on this thread.
        var foreground = SetWinEventHook(3, 3, IntPtr.Zero, onEvent, 0, 0, 2);
        var reorder = SetWinEventHook(0x8004, 0x8004, IntPtr.Zero, onEvent, 0, 0, 2);
        // Explorer can reorder an already-foreground window without another
        // foreground event. Check on the next frame, without forcing a repaint.
        var timer = SetTimer(IntPtr.Zero, UIntPtr.Zero, 15, IntPtr.Zero);
        try {
            if (timer == UIntPtr.Zero) return;
            Running = true;
            Check();
            Message message;
            while (GetMessageW(out message, IntPtr.Zero, 0, 0) > 0) {
                if (message.Id == 0x113 && message.WParam == timer) { // WM_TIMER, missed events
                    if (!Owned()) break;
                    Check();
                } else DispatchMessageW(ref message);
            }
        } finally {
            Running = false;
            if (timer != UIntPtr.Zero) KillTimer(IntPtr.Zero, timer);
            if (foreground != IntPtr.Zero) UnhookWinEvent(foreground);
            if (reorder != IntPtr.Zero) UnhookWinEvent(reorder);
        }
    }

    public static void Start(IntPtr window, uint pid) {
        widget = window;
        owner = pid;
        if (Owned()) new Thread(Watch) { IsBackground = true }.Start();
    }
}
