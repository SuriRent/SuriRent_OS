using System;
using System.ComponentModel;
using System.Globalization;
using System.Runtime.InteropServices;

[ComImport]
[Guid("602D4995-B13A-429B-A66E-1935E44F4317")]
[InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
interface ITaskbarList2
{
    void HrInit();
    void AddTab(IntPtr window);
    void DeleteTab(IntPtr window);
    void ActivateTab(IntPtr window);
    void SetActiveAlt(IntPtr window);
    void MarkFullscreenWindow(IntPtr window, [MarshalAs(UnmanagedType.Bool)] bool fullscreen);
}

class TaskbarHelper
{
    [StructLayout(LayoutKind.Sequential)]
    struct Rect { public int Left, Top, Right, Bottom; }

    [StructLayout(LayoutKind.Sequential)]
    struct MonitorInfo
    {
        public int Size;
        public Rect Monitor, WorkArea;
        public int Flags;
    }

    [DllImport("user32.dll")]
    static extern bool IsWindow(IntPtr window);

    [DllImport("user32.dll", SetLastError = true)]
    static extern IntPtr SetThreadDpiAwarenessContext(IntPtr context);

    [DllImport("user32.dll", SetLastError = true)]
    static extern bool GetWindowRect(IntPtr window, out Rect rect);

    [DllImport("dwmapi.dll")]
    static extern int DwmGetWindowAttribute(IntPtr window, int attribute, out Rect rect, int size);

    [DllImport("user32.dll")]
    static extern IntPtr MonitorFromWindow(IntPtr window, int flags);

    [DllImport("user32.dll", SetLastError = true)]
    static extern bool GetMonitorInfo(IntPtr monitor, ref MonitorInfo info);

    [DllImport("user32.dll", SetLastError = true)]
    static extern bool SetWindowPos(IntPtr window, IntPtr after, int x, int y, int width, int height, uint flags);

    static void FitWindow(IntPtr window)
    {
        if (SetThreadDpiAwarenessContext(new IntPtr(-4)) == IntPtr.Zero)
            throw new Win32Exception(Marshal.GetLastWin32Error());
        Rect outer, visible;
        if (!GetWindowRect(window, out outer))
            throw new Win32Exception(Marshal.GetLastWin32Error());
        Marshal.ThrowExceptionForHR(DwmGetWindowAttribute(window, 9, out visible, Marshal.SizeOf(typeof(Rect))));
        var info = new MonitorInfo { Size = Marshal.SizeOf(typeof(MonitorInfo)) };
        if (!GetMonitorInfo(MonitorFromWindow(window, 2), ref info))
            throw new Win32Exception(Marshal.GetLastWin32Error());

        // DWM excludes the invisible resize border; place that border outside the display.
        int left = visible.Left - outer.Left, top = visible.Top - outer.Top;
        int right = outer.Right - visible.Right, bottom = outer.Bottom - visible.Bottom;
        if (!SetWindowPos(window, IntPtr.Zero, info.Monitor.Left - left, info.Monitor.Top - top,
            info.Monitor.Right - info.Monitor.Left + left + right,
            info.Monitor.Bottom - info.Monitor.Top + top + bottom, 0x0004 | 0x0010))
            throw new Win32Exception(Marshal.GetLastWin32Error());
    }

    [STAThread]
    static int Main(string[] args)
    {
        try
        {
            ulong value;
            if (args.Length != 2 || !UInt64.TryParse(args[0], NumberStyles.None, CultureInfo.InvariantCulture, out value)
                || value == 0 || (args[1] != "0" && args[1] != "1" && args[1] != "fit"))
                throw new ArgumentException("Ongeldige venster- of taakbalkstatus.");

            var window = new IntPtr(unchecked((long)value));
            if (!IsWindow(window)) throw new ArgumentException("Het venster bestaat niet meer.");
            if (args[1] == "fit")
            {
                FitWindow(window);
                return 0;
            }
            object instance = Activator.CreateInstance(Type.GetTypeFromCLSID(
                new Guid("56FDF344-FD6D-11d0-958A-006097C9A090")));
            try
            {
                var taskbar = (ITaskbarList2)instance;
                taskbar.HrInit();
                taskbar.MarkFullscreenWindow(window, args[1] == "1");
            }
            finally { Marshal.ReleaseComObject(instance); }
            return 0;
        }
        catch (Exception error)
        {
            Console.Error.WriteLine(error.Message);
            return 1;
        }
    }
}
