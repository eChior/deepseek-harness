// Windows 7 window capture. Windows Graphics Capture does not exist there, so a screenshot comes from the first of:
// 1. the screen, when the whole window lies on one display and no other window covers it. The only part of the window
//    that the screen does not show is the sizing border of a maximized window, which gets the frame grey; the screen
//    is also the one source of what the window draws with OpenGL, such as Photoshop's canvas;
// 2. the window's DWM redirection surface (Aero only), which holds the window's own pixels while it is covered,
//    Direct3D content included. DwmGetDxSharedSurface is undocumented; user32 has exported it since Windows Vista;
// 3. PrintWindow, for windows that draw themselves with GDI. Chromium, WPF and Firefox windows render through
//    Direct3D and print black or stale frames, so they are skipped, and a single-colour result is discarded;
// 4. the screen again, when the only windows over the selected one are popups that it owns.
// When none of these can vouch for the pixels, the capture fails with WINDOW_OBSCURED instead of returning another
// window's pixels, a black frame or an old frame, which the model would take for the application's state.
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Drawing.Imaging;
using System.Globalization;
using System.Runtime.InteropServices;
using System.Text;
using DeepSeek.Cua.Protocol;

namespace DeepSeek.Cua.Windows;

internal static unsafe class LegacyWindowCapture
{
    private const string ObscuredMessage = "Windows 7 cannot capture this window now: another window covers part of it or it "
        + "is not entirely on one display, desktop composition (Aero) cannot provide its pixels, and it does not draw itself "
        + "for background capture. Read getAccessibilityTree instead. If an image is necessary, explain why, call "
        + "app.activate() so the whole window is visible, and capture again. If activate fails, Windows may still have "
        + "raised the window: capture once more, then ask the user to bring the window to the front.";

    private static readonly string[] Direct3DClasses = ["Chrome_WidgetWin_", "HwndWrapper[", "MozillaWindowClass"];
    private static readonly string[] Direct3DChildClasses = ["Chrome_RenderWidgetHostHWND", "Intermediate D3D Window"];

    internal static Task<object> Capture(AppState app, WindowState window, RequestContext context)
    {
        try { return Task.FromResult(CaptureCore(app, window, context)); }
        catch (Exception error) { return Task.FromException<object>(error); }
    }

    private static object CaptureCore(AppState app, WindowState window, RequestContext context)
    {
        var geometry = window.Geometry(app, context);
        if (Win32.IsIconic(window.Handle)) throw new NativeFailure("WINDOW_MINIMIZED", "Cannot capture a minimized window");
        var bounds = geometry.Pixels;
        var pixels = Pixels(window.Handle, bounds, context.Check, out var source)
            ?? throw new NativeFailure("WINDOW_OBSCURED", ObscuredMessage);
        Console.Error.WriteLine($"NATIVE_CAPTURE: Windows 7 capture from the {source}");

        var png = Encode(pixels, bounds.Width, bounds.Height);
        context.Check();
        if (4 * ((png.LongLength + 2) / 3) > context.Config.MaxResponseBytes)
            throw new NativeFailure("NATIVE_RESPONSE_LIMIT", "The screenshot exceeds the configured response byte limit");

        DesktopSession.RequireInteractive();
        var current = window.Geometry(app, context);
        if (current.Pixels.Width != bounds.Width || current.Pixels.Height != bounds.Height || current.Dpi != geometry.Dpi)
            throw new NativeFailure("WINDOW_CHANGED", "The window size or display scale changed during capture; capture the window again");
        window.Observe(current);
        return new
        {
            mimeType = "image/png", data = Convert.ToBase64String(png),
            pixelWidth = bounds.Width, pixelHeight = bounds.Height,
            windowId = window.Id.ToString(CultureInfo.InvariantCulture),
            bounds = current.Bounds, coordinateSpace = "window-pixels",
        };
    }

    // The BGRA pixels of the window's bounds on the screen from the first source above that vouches for them, or null.
    // check runs before each read and throws to abandon the capture; reader, when given, reads the redirection surface.
    internal static byte[]? Pixels(nint window, Win32.Rect bounds, Action check, out string source, SurfaceReader? reader = null)
    {
        source = "screen";
        var pixels = FromScreen(window, bounds, false, check);
        // The surface and PrintWindow hold a DPI-virtualized window at its unscaled size (see Win32.ScreenToClient):
        // they read the window's own area, which DWM enlarges to the bounds on the screen, and are enlarged the same way.
        var area = LogicalArea(window, bounds);
        if (pixels is null)
        {
            source = "redirection surface";
            pixels = Enlarge(WithinWindow(window, area, inner => FromRedirectionSurface(window, inner, check, reader)), area, bounds);
        }
        if (pixels is null)
        {
            source = "PrintWindow";
            pixels = Enlarge(WithinWindow(window, area, inner => FromPrintWindow(window, inner, check)), area, bounds);
        }
        // A popup that the window owns, such as a menu or Chromium's restore-pages bubble, belongs to its interface but
        // not to its pixels: the surface and PrintWindow leave it out, as Windows Graphics Capture does. Only when neither
        // can capture the window does the screen supply it with those popups, as the user sees it.
        if (pixels is null) { source = "screen with the window's own popups"; pixels = FromScreen(window, bounds, true, check); }
        return pixels;
    }

    // DWM's update counter of the window's redirection surface, which stays the same while the window does not redraw;
    // null without desktop composition.
    internal static ulong? SurfaceUpdate(nint window)
        => DwmGetDxSharedSurface(window, out _, out _, out _, out _, out var update) ? update : null;

    // The window's bounds on the screen in pixels, as WindowState.Geometry reads them.
    internal static bool Bounds(nint window, out Win32.Rect bounds)
        => ScreenRect(window, out bounds) && bounds.Width > 0 && bounds.Height > 0;

    private static byte[]? FromScreen(nint window, Win32.Rect bounds, bool ownedPopups, Action check)
    {
        if (Shown(window, bounds) is not { } shown || !Uncovered(window, shown, ownedPopups)) return null;
        check();
        var pixels = Render(shown.Width, shown.Height,
            (target, screen) => BitBlt(target, 0, 0, shown.Width, shown.Height, screen, shown.Left, shown.Top, SourceCopy));
        // A window that moved over the selected one during the copy left its pixels in the result.
        return pixels is not null && Uncovered(window, shown, ownedPopups) ? Pad(pixels, shown, bounds) : null;
    }

    // The part of the bounds that the screen shows of the window, when it lies on one display: all of them, or for a
    // maximized window the part inside the work area of its display (see Visible).
    private static Win32.Rect? Shown(nint window, Win32.Rect bounds)
    {
        if (Display(bounds) is not { } info) return null;
        var shown = Visible(window, bounds, info);
        var display = info.Monitor;
        if (shown.Width <= 0 || shown.Height <= 0 || shown.Left < display.Left || shown.Top < display.Top
            || shown.Right > display.Right || shown.Bottom > display.Bottom)
            return null;
        return shown;
    }

    // Windows 7 places the sizing border of a maximized window outside the work area of its display, where it does not
    // show: off the display, under the taskbar or over a neighbouring display. The extended frame bounds include it.
    private static Win32.Rect Visible(nint window, Win32.Rect bounds, MonitorInfo? display = null)
        => IsZoomed(window) && (display ?? Display(bounds)) is { } info ? Intersect(bounds, info.Work) : bounds;

    // The display that holds most of the rectangle.
    private static MonitorInfo? Display(Win32.Rect rectangle)
    {
        var monitor = MonitorFromRect(ref rectangle, 0);
        var info = new MonitorInfo { Size = Marshal.SizeOf<MonitorInfo>() };
        return monitor != 0 && GetMonitorInfo(monitor, ref info) ? info : null;
    }

    private static Win32.Rect Intersect(Win32.Rect first, Win32.Rect second) => new()
    {
        Left = Math.Max(first.Left, second.Left), Top = Math.Max(first.Top, second.Top),
        Right = Math.Min(first.Right, second.Right), Bottom = Math.Min(first.Bottom, second.Bottom),
    };

    // No visible top-level window above the window in the z-order intersects the area, apart from popups that the
    // window owns when ownedPopups is set.
    private static bool Uncovered(nint window, Win32.Rect bounds, bool ownedPopups)
    {
        for (var above = GetWindow(window, PreviousWindow); above != 0; above = GetWindow(above, PreviousWindow))
        {
            if (!Win32.IsWindowVisible(above) || Win32.IsIconic(above) || !ScreenRect(above, out var frame)) continue;
            if (ownedPopups && OwnedBy(above, window)) continue;
            var other = Visible(above, frame);
            if (other.Left < bounds.Right && bounds.Left < other.Right && other.Top < bounds.Bottom && bounds.Top < other.Bottom)
                return false;
        }
        return true;
    }

    // GetWindowRect reports a DPI-virtualized window in unscaled coordinates; its extended frame bounds, which exist
    // while Aero is on and so whenever virtualization does, are in screen pixels like the capture bounds.
    private static bool ScreenRect(nint window, out Win32.Rect rectangle)
        => Win32.DwmGetWindowAttribute(window, 9, out rectangle, Marshal.SizeOf<Win32.Rect>()) == 0 || Win32.GetWindowRect(window, out rectangle);

    // The capture bounds in the window's own coordinates, the bounds themselves unless the window is DPI-virtualized.
    private static Win32.Rect LogicalArea(nint window, Win32.Rect bounds)
    {
        var first = new Win32.Point { X = bounds.Left, Y = bounds.Top };
        var last = new Win32.Point { X = bounds.Right - 1, Y = bounds.Bottom - 1 };
        if (!Win32.PhysicalToLogicalPoint(window, ref first) || !Win32.PhysicalToLogicalPoint(window, ref last)) return bounds;
        if (first.X == bounds.Left && first.Y == bounds.Top && last.X == bounds.Right - 1 && last.Y == bounds.Bottom - 1) return bounds;
        // Rounding can carry the last pixel one past the window's own rectangle.
        if (!Win32.GetWindowRect(window, out var frame)) return bounds;
        var area = new Win32.Rect
        {
            Left = Math.Max(first.X, frame.Left), Top = Math.Max(first.Y, frame.Top),
            Right = Math.Min(last.X + 1, frame.Right), Bottom = Math.Min(last.Y + 1, frame.Bottom),
        };
        return area.Width > 0 && area.Height > 0 ? area : bounds;
    }

    // Scales the pixels of the window's own area to the capture bounds with bilinear filtering, as DWM scales the
    // window on the screen.
    private static byte[]? Enlarge(byte[]? pixels, Win32.Rect area, Win32.Rect bounds)
    {
        if (pixels is null || area.Width == bounds.Width && area.Height == bounds.Height) return pixels;
        using var source = ToBitmap(pixels, area.Width, area.Height);
        using var target = new Bitmap(bounds.Width, bounds.Height, PixelFormat.Format32bppRgb);
        using (var graphics = Graphics.FromImage(target))
        using (var attributes = new ImageAttributes())
        {
            graphics.InterpolationMode = InterpolationMode.HighQualityBilinear;
            graphics.PixelOffsetMode = PixelOffsetMode.HighQuality;
            // Mirrors the edge pixels for the filter instead of blending the border with transparent black.
            attributes.SetWrapMode(WrapMode.TileFlipXY);
            graphics.DrawImage(source, new Rectangle(0, 0, bounds.Width, bounds.Height), 0, 0, area.Width, area.Height, GraphicsUnit.Pixel, attributes);
        }
        var enlarged = new byte[checked(bounds.Width * bounds.Height * 4)];
        var data = target.LockBits(new Rectangle(0, 0, bounds.Width, bounds.Height), ImageLockMode.ReadOnly, PixelFormat.Format32bppRgb);
        try
        {
            for (var row = 0; row < bounds.Height; row++)
                Marshal.Copy(data.Scan0 + row * data.Stride, enlarged, row * bounds.Width * 4, bounds.Width * 4);
        }
        finally { target.UnlockBits(data); }
        return enlarged;
    }

    // The surface and PrintWindow hold the window rectangle, but the extended frame bounds of some windows reach past
    // it: those of Photoshop's dialogs are 5 pixels larger on every side. Reads the part inside the window rectangle and
    // gives the rest the frame grey, as for the Aero frame of Direct3D windows.
    private static byte[]? WithinWindow(nint window, Win32.Rect area, Func<Win32.Rect, byte[]?> read)
    {
        if (!Win32.GetWindowRect(window, out var frame)) return null;
        var inner = Intersect(area, frame);
        if (inner.Width <= 0 || inner.Height <= 0) return null;
        return read(inner) is { } pixels ? Pad(pixels, inner, area) : null;
    }

    // Places the pixels of the inner rectangle in the outer one, which contains it, and gives the rest the frame grey.
    private static byte[] Pad(byte[] pixels, Win32.Rect inner, Win32.Rect outer)
    {
        if (inner.Left == outer.Left && inner.Top == outer.Top && inner.Right == outer.Right && inner.Bottom == outer.Bottom) return pixels;
        var padded = new byte[checked(outer.Width * outer.Height * 4)];
        for (var index = 0; index < padded.Length; index += 4) padded[index] = padded[index + 1] = padded[index + 2] = FrameGrey;
        for (var row = 0; row < inner.Height; row++)
            Buffer.BlockCopy(pixels, row * inner.Width * 4, padded,
                ((inner.Top - outer.Top + row) * outer.Width + inner.Left - outer.Left) * 4, inner.Width * 4);
        return padded;
    }

    private static bool OwnedBy(nint popup, nint window)
    {
        // Owner chains are short; the bound only guards against a chain that changes while it is walked.
        var owner = popup;
        for (var depth = 0; depth < 16 && (owner = GetWindow(owner, Owner)) != 0; depth++)
            if (owner == window) return true;
        return false;
    }

    // DWM draws the Aero frame and caption itself, so the surface lacks them. Direct3D content is opaque and the
    // missing frame is transparent, which becomes a neutral grey that reads as frame rather than content. GDI writes no
    // alpha, so for GDI windows PrintWindow supplies the frame, caption and menu (Basic style) and the surface supplies
    // the client area, including Direct3D child windows that PrintWindow would leave black.
    private static byte[]? FromRedirectionSurface(nint window, Win32.Rect bounds, Action check, SurfaceReader? reader)
    {
        var surface = ReadRedirectionSurface(window, bounds, check, reader);
        if (surface is null) return null;
        if (DrawsThroughDirect3D(window))
        {
            for (var index = 0; index < surface.Length; index += 4)
                if (surface[index + 3] == 0) surface[index] = surface[index + 1] = surface[index + 2] = FrameGrey;
        }
        else if (FromPrintWindow(window, bounds, check) is { } printed && ClientArea(window, bounds) is { } client)
        {
            for (var row = client.Top; row < client.Bottom; row++)
                Buffer.BlockCopy(surface, (row * bounds.Width + client.Left) * 4, printed, (row * bounds.Width + client.Left) * 4, client.Width * 4);
            surface = printed;
        }
        return Uniform(surface) ? null : surface;
    }

    // The client rectangle relative to the capture bounds, clipped to them.
    private static Win32.Rect? ClientArea(nint window, Win32.Rect bounds)
    {
        var origin = new Win32.Point();
        if (!GetClientRect(window, out var client) || !ClientToScreen(window, ref origin)) return null;
        var area = new Win32.Rect
        {
            Left = Math.Max(0, origin.X - bounds.Left), Top = Math.Max(0, origin.Y - bounds.Top),
            Right = Math.Min(bounds.Width, origin.X - bounds.Left + client.Width), Bottom = Math.Min(bounds.Height, origin.Y - bounds.Top + client.Height),
        };
        return area.Width > 0 && area.Height > 0 ? area : null;
    }

    private static byte[]? ReadRedirectionSurface(nint window, Win32.Rect bounds, Action check, SurfaceReader? reader)
    {
        if (DwmIsCompositionEnabled(out var composed) != 0 || !composed) return null;
        if (!DwmGetDxSharedSurface(window, out var handle, out _, out _, out _, out _) || handle == 0) return null;
        if (!Win32.GetWindowRect(window, out var frame)) return null;
        int left = bounds.Left - frame.Left, top = bounds.Top - frame.Top;
        if (left < 0 || top < 0) return null;
        check();
        if (reader is not null) return reader.Read(handle, bounds, left, top);
        using var owned = new SurfaceReader();
        return owned.Read(handle, bounds, left, top);
    }

    // A Direct3D 11 device that copies redirection surfaces to memory. A screenshot uses one for its single read; a
    // preview keeps one, with its staging texture, for its capture thread, since creating them costs more than the copy.
    internal sealed class SurfaceReader : IDisposable
    {
        private nint device, immediate, staging;
        private Texture2DDescription stagingDescription;

        internal byte[]? Read(nint handle, Win32.Rect bounds, int left, int top)
        {
            if (device == 0 && D3D11CreateDevice(0, HardwareDriver, 0, 0, 0, 0, D3D11SdkVersion, out device, out _, out immediate) < 0)
            {
                Dispose();
                return null;
            }
            var deviceTable = *(nint**)device;
            var textureIid = new Guid("6F15AAF2-D208-4E89-9AB4-489535D34F9C");
            nint shared = 0;
            try
            {
                // ID3D11Device::OpenSharedResource (slot 28) fails when DWM composes on another adapter.
                if (((delegate* unmanaged[Stdcall]<nint, nint, Guid*, nint*, int>)deviceTable[28])(device, handle, &textureIid, &shared) < 0)
                    return null;
                Texture2DDescription description;
                // ID3D11Texture2D::GetDesc (slot 10)
                ((delegate* unmanaged[Stdcall]<nint, Texture2DDescription*, void>)(*(nint**)shared)[10])(shared, &description);
                var bgra = description.Format is 87 or 88 or 91;
                if (!bgra && description.Format is not (28 or 29)) return null;
                if (description.MipLevels != 1 || description.ArraySize != 1 || description.SampleCount != 1
                    || left + bounds.Width > description.Width || top + bounds.Height > description.Height) return null;
                description.Usage = StagingUsage;
                description.BindFlags = 0;
                description.CpuAccessFlags = CpuAccessRead;
                description.MiscFlags = 0;
                if (staging == 0 || !Matches(description))
                {
                    if (staging != 0) Marshal.Release(staging);
                    nint created = 0;
                    // ID3D11Device::CreateTexture2D (slot 5)
                    var result = ((delegate* unmanaged[Stdcall]<nint, Texture2DDescription*, nint, nint*, int>)deviceTable[5])(device, &description, 0, &created);
                    staging = created;
                    if (result < 0)
                    {
                        Dispose();
                        return null;
                    }
                    stagingDescription = description;
                }
                var contextTable = *(nint**)immediate;
                // ID3D11DeviceContext::CopyResource (slot 47)
                ((delegate* unmanaged[Stdcall]<nint, nint, nint, void>)contextTable[47])(immediate, staging, shared);
                MappedSubresource mapped;
                // ID3D11DeviceContext::Map (slot 14) waits for the copy. A removed device fails here and is created anew.
                if (((delegate* unmanaged[Stdcall]<nint, nint, uint, uint, uint, MappedSubresource*, int>)contextTable[14])(immediate, staging, 0, MapRead, 0, &mapped) < 0)
                {
                    Dispose();
                    return null;
                }
                var pixels = new byte[checked(bounds.Width * bounds.Height * 4)];
                try
                {
                    for (var row = 0; row < bounds.Height; row++)
                        Marshal.Copy(mapped.Data + (top + row) * (nint)mapped.RowPitch + left * 4, pixels, row * bounds.Width * 4, bounds.Width * 4);
                }
                // ID3D11DeviceContext::Unmap (slot 15)
                finally { ((delegate* unmanaged[Stdcall]<nint, nint, uint, void>)contextTable[15])(immediate, staging, 0); }
                if (!bgra)
                    for (var index = 0; index < pixels.Length; index += 4) (pixels[index], pixels[index + 2]) = (pixels[index + 2], pixels[index]);
                return pixels;
            }
            finally
            {
                if (shared != 0) Marshal.Release(shared);
            }
        }

        private bool Matches(Texture2DDescription description)
            => description.Width == stagingDescription.Width && description.Height == stagingDescription.Height
                && description.Format == stagingDescription.Format && description.SampleQuality == stagingDescription.SampleQuality;

        public void Dispose()
        {
            foreach (var pointer in new[] { staging, immediate, device })
                if (pointer != 0) Marshal.Release(pointer);
            staging = immediate = device = 0;
        }
    }

    private static byte[]? FromPrintWindow(nint window, Win32.Rect bounds, Action check)
    {
        if (DrawsThroughDirect3D(window) || !Win32.GetWindowRect(window, out var frame) || frame.Width <= 0 || frame.Height <= 0)
            return null;
        int left = bounds.Left - frame.Left, top = bounds.Top - frame.Top;
        if (left < 0 || top < 0 || left + bounds.Width > frame.Width || top + bounds.Height > frame.Height) return null;
        check();
        var printed = Render(frame.Width, frame.Height, (target, _) => PrintWindow(window, target, 0));
        if (printed is null) return null;
        var pixels = new byte[checked(bounds.Width * bounds.Height * 4)];
        for (var row = 0; row < bounds.Height; row++)
            Buffer.BlockCopy(printed, ((top + row) * frame.Width + left) * 4, pixels, row * bounds.Width * 4, bounds.Width * 4);
        return Uniform(pixels) ? null : pixels;
    }

    private static bool DrawsThroughDirect3D(nint window)
    {
        var name = ClassName(window);
        if (Direct3DClasses.Any(prefix => name.StartsWith(prefix, StringComparison.Ordinal))) return true;
        var found = false;
        EnumChildWindows(window, (child, _) =>
        {
            found = Direct3DChildClasses.Contains(ClassName(child));
            return !found;
        }, 0);
        return found;
    }

    private static string ClassName(nint window)
    {
        var name = new StringBuilder(256);
        return GetClassName(window, name, name.Capacity) > 0 ? name.ToString() : "";
    }

    // A frame of one colour is what a window that cannot draw itself for capture prints.
    private static bool Uniform(byte[] pixels)
    {
        for (var index = 4; index < pixels.Length; index += 4)
            if (pixels[index] != pixels[0] || pixels[index + 1] != pixels[1] || pixels[index + 2] != pixels[2]) return false;
        return true;
    }

    // Draws into a top-down 32-bit DIB section and returns its BGRA pixels; the second argument is the screen DC.
    private static byte[]? Render(int width, int height, Func<nint, nint, bool> draw)
    {
        var screen = Win32.GetDC(0);
        var target = CreateCompatibleDC(screen);
        var header = new BitmapInfoHeader { Size = Marshal.SizeOf<BitmapInfoHeader>(), Width = width, Height = -height, Planes = 1, BitCount = 32 };
        var bitmap = CreateDIBSection(screen, ref header, 0, out var bits, 0, 0);
        var previous = bitmap == 0 ? 0 : SelectObject(target, bitmap);
        try
        {
            if (bitmap == 0 || !draw(target, screen)) return null;
            GdiFlush();
            var pixels = new byte[checked(width * height * 4)];
            Marshal.Copy(bits, pixels, 0, pixels.Length);
            return pixels;
        }
        finally
        {
            if (previous != 0) SelectObject(target, previous);
            if (bitmap != 0) DeleteObject(bitmap);
            DeleteDC(target);
            Win32.ReleaseDC(0, screen);
        }
    }

    private static byte[] Encode(byte[] pixels, int width, int height)
    {
        using var bitmap = ToBitmap(pixels, width, height);
        using var stream = new MemoryStream();
        bitmap.Save(stream, ImageFormat.Png);
        return stream.ToArray();
    }

    internal static Bitmap ToBitmap(byte[] pixels, int width, int height)
    {
        // 32bppRgb ignores alpha, which the redirection surface leaves at zero outside the client area.
        var bitmap = new Bitmap(width, height, PixelFormat.Format32bppRgb);
        var data = bitmap.LockBits(new Rectangle(0, 0, width, height), ImageLockMode.WriteOnly, PixelFormat.Format32bppRgb);
        try
        {
            for (var row = 0; row < height; row++)
                Marshal.Copy(pixels, row * width * 4, data.Scan0 + row * data.Stride, width * 4);
        }
        finally { bitmap.UnlockBits(data); }
        return bitmap;
    }

    private const byte FrameGrey = 0xE0;
    private const uint PreviousWindow = 3;
    private const uint Owner = 4;
    private const uint SourceCopy = 0x00CC0020;
    private const uint HardwareDriver = 1;
    private const uint D3D11SdkVersion = 7;
    private const uint StagingUsage = 3;
    private const uint CpuAccessRead = 0x20000;
    private const uint MapRead = 1;

    [StructLayout(LayoutKind.Sequential)]
    private struct Texture2DDescription
    {
        internal uint Width, Height, MipLevels, ArraySize, Format, SampleCount, SampleQuality, Usage, BindFlags, CpuAccessFlags, MiscFlags;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct MappedSubresource { internal nint Data; internal uint RowPitch, DepthPitch; }

    [StructLayout(LayoutKind.Sequential)]
    private struct BitmapInfoHeader
    {
        internal int Size, Width, Height;
        internal ushort Planes, BitCount;
        internal uint Compression, SizeImage;
        internal int XPelsPerMeter, YPelsPerMeter;
        internal uint ClrUsed, ClrImportant;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct MonitorInfo { internal int Size; internal Win32.Rect Monitor, Work; internal uint Flags; }

    private delegate bool ChildVisitor(nint window, nint parameter);

    [DllImport("user32.dll")] [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool DwmGetDxSharedSurface(nint window, out nint surface, out long adapter, out uint format, out uint presentFlags, out ulong updateId);
    [DllImport("dwmapi.dll")] private static extern int DwmIsCompositionEnabled([MarshalAs(UnmanagedType.Bool)] out bool enabled);
    [DllImport("d3d11.dll", ExactSpelling = true)]
    private static extern int D3D11CreateDevice(nint adapter, uint driverType, nint software, uint flags, nint featureLevels,
        uint featureLevelCount, uint sdkVersion, out nint device, out uint featureLevel, out nint immediateContext);
    [DllImport("user32.dll")] [return: MarshalAs(UnmanagedType.Bool)] private static extern bool PrintWindow(nint window, nint dc, uint flags);
    [DllImport("user32.dll")] private static extern nint GetWindow(nint window, uint command);
    [DllImport("user32.dll")] [return: MarshalAs(UnmanagedType.Bool)] private static extern bool GetClientRect(nint window, out Win32.Rect rectangle);
    [DllImport("user32.dll")] [return: MarshalAs(UnmanagedType.Bool)] private static extern bool ClientToScreen(nint window, ref Win32.Point point);
    [DllImport("user32.dll", EntryPoint = "GetClassNameW", CharSet = CharSet.Unicode)] private static extern int GetClassName(nint window, StringBuilder name, int capacity);
    [DllImport("user32.dll")] [return: MarshalAs(UnmanagedType.Bool)] private static extern bool EnumChildWindows(nint parent, ChildVisitor visitor, nint parameter);
    [DllImport("user32.dll")] [return: MarshalAs(UnmanagedType.Bool)] private static extern bool IsZoomed(nint window);
    [DllImport("user32.dll")] private static extern nint MonitorFromRect(ref Win32.Rect rectangle, uint flags);
    [DllImport("user32.dll", EntryPoint = "GetMonitorInfoW")] [return: MarshalAs(UnmanagedType.Bool)] private static extern bool GetMonitorInfo(nint monitor, ref MonitorInfo info);
    [DllImport("gdi32.dll")] private static extern nint CreateCompatibleDC(nint dc);
    [DllImport("gdi32.dll")] [return: MarshalAs(UnmanagedType.Bool)] private static extern bool DeleteDC(nint dc);
    [DllImport("gdi32.dll")] private static extern nint CreateDIBSection(nint dc, ref BitmapInfoHeader header, uint usage, out nint bits, nint section, uint offset);
    [DllImport("gdi32.dll")] private static extern nint SelectObject(nint dc, nint value);
    [DllImport("gdi32.dll")] [return: MarshalAs(UnmanagedType.Bool)] private static extern bool DeleteObject(nint value);
    [DllImport("gdi32.dll")] [return: MarshalAs(UnmanagedType.Bool)] private static extern bool BitBlt(nint target, int x, int y, int width, int height, nint source, int sourceX, int sourceY, uint operation);
    [DllImport("gdi32.dll")] [return: MarshalAs(UnmanagedType.Bool)] private static extern bool GdiFlush();
}
