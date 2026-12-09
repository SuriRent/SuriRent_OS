using System;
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
    [DllImport("user32.dll")]
    static extern bool IsWindow(IntPtr window);

    [STAThread]
    static int Main(string[] args)
    {
        try
        {
            ulong value;
            if (args.Length != 2 || !UInt64.TryParse(args[0], NumberStyles.None, CultureInfo.InvariantCulture, out value)
                || value == 0 || (args[1] != "0" && args[1] != "1"))
                throw new ArgumentException("Ongeldige venster- of taakbalkstatus.");

            var window = new IntPtr(unchecked((long)value));
            if (!IsWindow(window)) throw new ArgumentException("Het venster bestaat niet meer.");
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
