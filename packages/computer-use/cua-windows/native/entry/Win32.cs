// Native desktop operations keep physical pixels and process identity at the Windows edge.
using System.Runtime.InteropServices;
using System.Text;
using Microsoft.WindowsAPICodePack.Shell.PropertySystem;
using Forms = System.Windows.Forms;

namespace DeepSeek.Cua.Windows;

internal static class Win32
{
    internal const int SM_CXDOUBLECLK = 36;
    internal const int SM_CYDOUBLECLK = 37;
    internal const int SM_XVIRTUALSCREEN = 76;
    internal const int SM_YVIRTUALSCREEN = 77;
    internal const int SM_CXVIRTUALSCREEN = 78;
    internal const int SM_CYVIRTUALSCREEN = 79;

    internal const uint GA_ROOT = 2;
    internal const int GCL_STYLE = -26;
    internal const uint CS_DBLCLKS = 0x0008;
    internal const uint MONITOR_DEFAULTTONEAREST = 2;
    internal const int MDT_EFFECTIVE_DPI = 0;

    internal const uint CWP_SKIPINVISIBLE = 0x0001;
    internal const uint CWP_SKIPDISABLED = 0x0002;
    internal const uint CWP_SKIPTRANSPARENT = 0x0004;

    internal const uint WM_MOUSEMOVE = 0x0200;

    internal const uint MOUSEEVENTF_MOVE = 0x0001;
    internal const uint MOUSEEVENTF_LEFTDOWN = 0x0002;
    internal const uint MOUSEEVENTF_LEFTUP = 0x0004;
    internal const uint MOUSEEVENTF_RIGHTDOWN = 0x0008;
    internal const uint MOUSEEVENTF_RIGHTUP = 0x0010;
    internal const uint MOUSEEVENTF_MIDDLEDOWN = 0x0020;
    internal const uint MOUSEEVENTF_MIDDLEUP = 0x0040;
    internal const uint MOUSEEVENTF_WHEEL = 0x0800;
    internal const uint MOUSEEVENTF_HWHEEL = 0x1000;
    internal const uint MOUSEEVENTF_VIRTUALDESK = 0x4000;
    internal const uint MOUSEEVENTF_ABSOLUTE = 0x8000;
    internal const uint MK_LBUTTON = 0x0001;
    internal const uint MK_RBUTTON = 0x0002;
    internal const uint MK_SHIFT = 0x0004;
    internal const uint MK_CONTROL = 0x0008;
    internal const uint MK_MBUTTON = 0x0010;

    // Windows 7 lacks combase.dll, WinRT, per-window DPI and package identities. The wrappers below keep the callers
    // unchanged there: the CLR already joined the dispatcher thread to the MTA (S_FALSE), the system DPI applies to
    // every window, and no process has a package identity (APPMODEL_ERROR_NO_APPLICATION).
    internal static readonly bool IsWindows7 = !OperatingSystem.IsWindowsVersionAtLeast(6, 2);
    private static readonly Lazy<uint> SystemDpi = new(() =>
    {
        var screen = GetDC(0);
        try { return (uint)GetDeviceCaps(screen, 88); }
        finally { ReleaseDC(0, screen); }
    });

    internal static int RoInitialize(uint initialization) => IsWindows7 ? 1 : RoInitializeCore(initialization);
    internal static void RoUninitialize() { if (!IsWindows7) RoUninitializeCore(); }
    internal static uint GetDpiForWindow(nint window) => IsWindows7 ? SystemDpi.Value : GetDpiForWindowCore(window);
    internal static nint SetThreadDpiAwarenessContext(nint context) => IsWindows7 ? 0 : SetThreadDpiAwarenessContextCore(context);
    internal static int GetApplicationUserModelId(nint process, ref uint length, StringBuilder? value)
        => IsWindows7 ? 15703 : GetApplicationUserModelIdCore(process, ref length, value);

    // With Aero on, Windows 7 draws the windows of a DPI-unaware process at 96 dpi and DWM enlarges them (DPI
    // virtualization). The screen, the pointer, UI Automation and the extended frame bounds use physical pixels, but
    // user32 keeps such a window, its children and their hit testing in the unscaled coordinates of its process, also
    // for a DPI-aware caller, so a physical point has to be converted first. A window that is not virtualized keeps
    // the point as it is. The later-Windows path stays as written for per-monitor-aware threads.
    internal static nint WindowFromPoint(Point point) => IsWindows7 ? WindowFromPhysicalPoint(point) : WindowFromPointCore(point);
    internal static bool ScreenToClient(nint window, ref Point point)
    {
        if (IsWindows7) PhysicalToLogicalPoint(GetAncestor(window, GA_ROOT), ref point);
        return ScreenToClientCore(window, ref point);
    }

    // moveBy counts physical pixels from the middle of the client area, so on Windows 7 these two describe that area as
    // the screen shows it. The conversion refuses points outside the window; the corners of a client area are inside.
    internal static bool GetClientRect(nint window, out Rect rectangle)
    {
        if (!GetClientRectCore(window, out rectangle)) return false;
        if (!IsWindows7 || rectangle.Width <= 0 || rectangle.Height <= 0) return true;
        Point first = default, last = new() { X = rectangle.Right - 1, Y = rectangle.Bottom - 1 };
        if (!PhysicalClientPoint(window, ref first) || !PhysicalClientPoint(window, ref last)) return false;
        rectangle = new() { Right = last.X - first.X + 1, Bottom = last.Y - first.Y + 1 };
        return true;
    }
    internal static bool ClientToScreen(nint window, ref Point point)
    {
        if (!IsWindows7) return ClientToScreenCore(window, ref point);
        Point origin = default;
        if (!PhysicalClientPoint(window, ref origin)) return false;
        point = new() { X = origin.X + point.X, Y = origin.Y + point.Y };
        return true;
    }
    private static bool PhysicalClientPoint(nint window, ref Point point)
        => ClientToScreenCore(window, ref point) && LogicalToPhysicalPoint(window, ref point);

    [DllImport("combase.dll", EntryPoint = "RoInitialize")] private static extern int RoInitializeCore(uint initialization);
    [DllImport("combase.dll", EntryPoint = "RoUninitialize")] private static extern void RoUninitializeCore();
    [DllImport("user32.dll")] internal static extern nint GetDC(nint window);
    [DllImport("user32.dll")] internal static extern int ReleaseDC(nint window, nint dc);
    [DllImport("gdi32.dll")] internal static extern int GetDeviceCaps(nint dc, int index);
    [DllImport("user32.dll", EntryPoint = "GetWindowLongPtrW")] internal static extern nint GetWindowLongPtr(nint window, int index);
    [DllImport("user32.dll")] [return: MarshalAs(UnmanagedType.Bool)] internal static extern bool GetCursorPos(out Point point);
    internal delegate bool WindowVisitor(nint window, nint parameter);

    [StructLayout(LayoutKind.Sequential)] internal struct Point
    {
        internal int X, Y;

        internal Point AtDpi(uint from, uint to) => new()
        {
            X = (int)Math.Round((double)X * to / from),
            Y = (int)Math.Round((double)Y * to / from),
        };
    }
    [StructLayout(LayoutKind.Sequential)] internal struct Rect
    {
        internal int Left, Top, Right, Bottom;
        internal int Width => Right - Left;
        internal int Height => Bottom - Top;

        internal Point FromCenter(int dx, int dy) => new()
        {
            X = (int)Math.Max(Left, Math.Min(Right - 1L, Left + Width / 2L + dx)),
            Y = (int)Math.Max(Top, Math.Min(Bottom - 1L, Top + Height / 2L + dy)),
        };
    }
    [StructLayout(LayoutKind.Sequential)] internal struct GuiThreadInfo
    {
        internal uint Size, Flags;
        internal nint Active, Focus, Capture, MenuOwner, MoveSize, Caret;
        internal Rect CaretRect;
    }
    [StructLayout(LayoutKind.Sequential)] internal struct Input { internal uint Type; internal InputData Data; }
    [StructLayout(LayoutKind.Explicit)] internal struct InputData
    {
        [FieldOffset(0)] internal MouseInput Mouse;
        [FieldOffset(0)] internal KeyboardInput Keyboard;
    }
    [StructLayout(LayoutKind.Sequential)] internal struct MouseInput
    {
        internal int X, Y;
        internal uint Data, Flags, Time;
        internal nuint Extra;
    }
    [StructLayout(LayoutKind.Sequential)] internal struct KeyboardInput
    {
        internal ushort Key, Scan;
        internal uint Flags, Time;
        internal nuint Extra;
    }

    [DllImport("user32.dll")] [return: MarshalAs(UnmanagedType.Bool)] internal static extern bool EnumWindows(WindowVisitor visitor, nint parameter);
    [DllImport("user32.dll")] internal static extern uint GetWindowThreadProcessId(nint window, out uint processId);
    [DllImport("user32.dll")] [return: MarshalAs(UnmanagedType.Bool)] internal static extern bool IsWindow(nint window);
    [DllImport("user32.dll")] [return: MarshalAs(UnmanagedType.Bool)] internal static extern bool IsWindowVisible(nint window);
    [DllImport("user32.dll")] [return: MarshalAs(UnmanagedType.Bool)] internal static extern bool IsIconic(nint window);
    [DllImport("user32.dll")] internal static extern nint GetForegroundWindow();
    [DllImport("user32.dll")] internal static extern nint GetAncestor(nint window, uint flags);
    [DllImport("user32.dll", EntryPoint = "GetClassNameW", CharSet = CharSet.Unicode, SetLastError = true)] internal static extern int GetClassName(nint window, StringBuilder name, int maximum);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] internal static extern int GetWindowText(nint window, StringBuilder text, int maximum);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] internal static extern int GetWindowTextLength(nint window);
    [DllImport("user32.dll")] [return: MarshalAs(UnmanagedType.Bool)] internal static extern bool GetWindowRect(nint window, out Rect rectangle);
    [DllImport("dwmapi.dll")] internal static extern int DwmGetWindowAttribute(nint window, int attribute, out Rect rectangle, int size);
    [DllImport("dwmapi.dll")] internal static extern int DwmGetWindowAttribute(nint window, int attribute, out int value, int size);
    [DllImport("user32.dll", EntryPoint = "GetDpiForWindow")] private static extern uint GetDpiForWindowCore(nint window);
    [DllImport("user32.dll", EntryPoint = "SetThreadDpiAwarenessContext")] private static extern nint SetThreadDpiAwarenessContextCore(nint context);
    [DllImport("user32.dll")] internal static extern nint MonitorFromWindow(nint window, uint flags);
    [DllImport("shcore.dll")] private static extern int GetDpiForMonitor(nint monitor, int type, out uint x, out uint y);

    // The display DPI of the window's monitor regardless of the window's DPI awareness, or 0 when unavailable.
    // Windows 7 has one DPI for all monitors and no GetDpiForMonitor. Equal to GetDpiForWindow there, it leaves a point
    // from ScreenToClient, which is in the window's own units already, as it is.
    internal static uint MonitorDpi(nint window)
    {
        if (IsWindows7) return SystemDpi.Value;
        return GetDpiForMonitor(MonitorFromWindow(window, MONITOR_DEFAULTTONEAREST), MDT_EFFECTIVE_DPI, out var dpi, out _) == 0
            ? dpi : 0;
    }
    [DllImport("user32.dll")] [return: MarshalAs(UnmanagedType.Bool)] internal static extern bool SetForegroundWindow(nint window);
    [DllImport("user32.dll")] [return: MarshalAs(UnmanagedType.Bool)] internal static extern bool ShowWindowAsync(nint window, int command);
    [DllImport("user32.dll")] [return: MarshalAs(UnmanagedType.Bool)] internal static extern bool GetGUIThreadInfo(uint thread, ref GuiThreadInfo info);
    [DllImport("kernel32.dll")] internal static extern uint GetCurrentThreadId();
    [DllImport("user32.dll", SetLastError = true)] [return: MarshalAs(UnmanagedType.Bool)] internal static extern bool AttachThreadInput(uint thread, uint targetThread, [MarshalAs(UnmanagedType.Bool)] bool attach);
    [DllImport("user32.dll", SetLastError = true)] internal static extern nint SetFocus(nint window);
    [DllImport("user32.dll", SetLastError = true)] [return: MarshalAs(UnmanagedType.Bool)] internal static extern bool GetKeyboardState([Out] byte[] state);
    [DllImport("user32.dll", SetLastError = true)] [return: MarshalAs(UnmanagedType.Bool)] internal static extern bool SetKeyboardState([In] byte[] state);
    [DllImport("user32.dll", SetLastError = true)] internal static extern uint SendInput(uint count, Input[] inputs, int size);
    [DllImport("user32.dll", EntryPoint = "PostMessageW", SetLastError = true)] [return: MarshalAs(UnmanagedType.Bool)] internal static extern bool PostMessage(nint window, uint message, nuint wParam, nint lParam);
    [DllImport("user32.dll", EntryPoint = "MapVirtualKeyExW")] internal static extern uint MapVirtualKeyEx(Forms.Keys key, uint mapType, nint layout);
    [DllImport("user32.dll")] internal static extern nint GetKeyboardLayout(uint thread);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] internal static extern short VkKeyScanEx(char character, nint layout);
    [DllImport("user32.dll")] internal static extern int GetSystemMetrics(int index);
    [DllImport("user32.dll", EntryPoint = "WindowFromPoint")] private static extern nint WindowFromPointCore(Point point);
    [DllImport("user32.dll")] private static extern nint WindowFromPhysicalPoint(Point point);
    [DllImport("user32.dll")] [return: MarshalAs(UnmanagedType.Bool)] internal static extern bool PhysicalToLogicalPoint(nint window, ref Point point);
    [DllImport("user32.dll")] internal static extern nint ChildWindowFromPointEx(nint parent, Point point, uint flags);
    [DllImport("user32.dll")] [return: MarshalAs(UnmanagedType.Bool)] private static extern bool LogicalToPhysicalPoint(nint window, ref Point point);
    [DllImport("user32.dll", EntryPoint = "GetClientRect")] [return: MarshalAs(UnmanagedType.Bool)] private static extern bool GetClientRectCore(nint window, out Rect rectangle);
    [DllImport("user32.dll", EntryPoint = "ClientToScreen")] [return: MarshalAs(UnmanagedType.Bool)] private static extern bool ClientToScreenCore(nint window, ref Point point);
    [DllImport("user32.dll", EntryPoint = "ScreenToClient")] [return: MarshalAs(UnmanagedType.Bool)] private static extern bool ScreenToClientCore(nint window, ref Point point);

    [DllImport("user32.dll")] [return: MarshalAs(UnmanagedType.Bool)] internal static extern bool IsChild(nint parent, nint window);
    [DllImport("user32.dll")] internal static extern uint GetDoubleClickTime();
    [DllImport("user32.dll", EntryPoint = "GetClassLongPtrW")] internal static extern nuint GetClassLongPtr(nint window, int index);
    [DllImport("user32.dll", SetLastError = true)] [return: MarshalAs(UnmanagedType.Bool)] internal static extern bool SystemParametersInfo(uint action, uint parameter, out uint value, uint flags);
    [DllImport("user32.dll", SetLastError = true)] internal static extern nint OpenInputDesktop(uint flags, [MarshalAs(UnmanagedType.Bool)] bool inherit, uint access);
    [DllImport("user32.dll")] [return: MarshalAs(UnmanagedType.Bool)] internal static extern bool CloseDesktop(nint desktop);
    [DllImport("user32.dll", CharSet = CharSet.Unicode, SetLastError = true)] [return: MarshalAs(UnmanagedType.Bool)] internal static extern bool GetUserObjectInformation(nint handle, int index, StringBuilder value, int length, out int needed);
    [DllImport("wtsapi32.dll", SetLastError = true)] [return: MarshalAs(UnmanagedType.Bool)] internal static extern bool WTSQuerySessionInformation(nint server, int session, int information, out nint buffer, out int bytes);
    [DllImport("wtsapi32.dll")] internal static extern void WTSFreeMemory(nint memory);

    [DllImport("user32.dll", SetLastError = true)] [return: MarshalAs(UnmanagedType.Bool)] internal static extern bool OpenClipboard(nint owner);
    [DllImport("user32.dll")] [return: MarshalAs(UnmanagedType.Bool)] internal static extern bool CloseClipboard();
    [DllImport("user32.dll")] [return: MarshalAs(UnmanagedType.Bool)] internal static extern bool EmptyClipboard();
    [DllImport("user32.dll")] internal static extern nint GetClipboardOwner();
    [DllImport("user32.dll")] internal static extern nint GetOpenClipboardWindow();
    [DllImport("user32.dll")] internal static extern uint GetClipboardSequenceNumber();
    [DllImport("user32.dll", SetLastError = true)] internal static extern uint EnumClipboardFormats(uint previous);
    [DllImport("user32.dll", SetLastError = true)] internal static extern nint GetClipboardData(uint format);
    [DllImport("user32.dll", SetLastError = true)] internal static extern nint SetClipboardData(uint format, nint data);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] internal static extern uint RegisterClipboardFormat(string name);
    [DllImport("kernel32.dll", SetLastError = true)] internal static extern nint GlobalAlloc(uint flags, nuint bytes);
    [DllImport("kernel32.dll", SetLastError = true)] internal static extern nint GlobalLock(nint memory);
    [DllImport("kernel32.dll")] [return: MarshalAs(UnmanagedType.Bool)] internal static extern bool GlobalUnlock(nint memory);
    [DllImport("kernel32.dll", SetLastError = true)] internal static extern nuint GlobalSize(nint memory);
    [DllImport("kernel32.dll")] internal static extern nint GlobalFree(nint memory);

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)] internal static extern uint GetFinalPathNameByHandle(Microsoft.Win32.SafeHandles.SafeFileHandle file, StringBuilder path, uint length, uint flags);

    [DllImport("shell32.dll", PreserveSig = true)]
    internal static extern int SHGetPropertyStoreForWindow(nint window, ref Guid id,
        [MarshalAs(UnmanagedType.Interface)] out IPropertyStore? store);
    [DllImport("kernel32.dll", EntryPoint = "GetApplicationUserModelId", CharSet = CharSet.Unicode, ExactSpelling = true)]
    private static extern int GetApplicationUserModelIdCore(nint process, ref uint length, StringBuilder? value);
    [DllImport("kernel32.dll", EntryPoint = "QueryFullProcessImageNameW", CharSet = CharSet.Unicode, ExactSpelling = true, SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    internal static extern bool QueryFullProcessImageName(nint process, uint flags, StringBuilder name, ref uint length);
    [DllImport("kernel32.dll", SetLastError = true)]
    internal static extern nint OpenProcess(uint access, [MarshalAs(UnmanagedType.Bool)] bool inherit, uint processId);
    [DllImport("kernel32.dll")] internal static extern nint GetCurrentProcess();
    [DllImport("advapi32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    internal static extern bool OpenProcessToken(nint process, uint access, out nint token);
    [DllImport("advapi32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    internal static extern bool GetTokenInformation(nint token, int information, nint buffer, uint length, out uint needed);
    [DllImport("advapi32.dll")] internal static extern nint GetSidSubAuthorityCount(nint sid);
    [DllImport("advapi32.dll")] internal static extern nint GetSidSubAuthority(nint sid, uint index);
    [DllImport("kernel32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    internal static extern bool CloseHandle(nint handle);
    [DllImport("kernel32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    internal static extern bool ProcessIdToSessionId(uint processId, out uint sessionId);
}
