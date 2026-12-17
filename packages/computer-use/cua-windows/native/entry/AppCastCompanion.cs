// Windows 7 application previews. The app-cast plugin's own helper captures through Windows Graphics Capture and hands
// frames to Desktop as shared NT-handle textures, and Windows 7 has neither: its Direct3D 11 cannot create NT handles
// (WDDM 1.1). There the Computer Use provider starts this executable as the app-cast companion instead. It speaks the
// helper's line protocol over the Host's named pipe, reads the window with LegacyWindowCapture a few times a second,
// and sends each changed picture, scaled down to the preview size, as a JPEG in a frame event.
using System.Drawing;
using System.Drawing.Imaging;
using System.IO.Pipes;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.Json.Nodes;
using DeepSeek.Cua.Protocol;

namespace DeepSeek.Cua.Windows;

internal static class AppCastCompanion
{
    private const string PipePrefix = @"\\.\pipe\";
    // The longest edge of a preview panel in CSS pixels; pictures stay this sharp when the panel is at its largest.
    private const int MaxEdge = 720;
    private const long JpegQuality = 75;
    private static readonly TimeSpan Recheck = TimeSpan.FromSeconds(2);
    private static readonly ImageCodecInfo JpegCodec = ImageCodecInfo.GetImageEncoders().First(codec => codec.FormatID == ImageFormat.Jpeg.Guid);

    /// <summary>Serve the Host on its pipe until it closes the pipe.</summary>
    /// <param name="socket">Named pipe the Host listens on.</param>
    /// <param name="hostPid">Host process, which must own the pipe.</param>
    /// <param name="connectTimeoutMs">Deadline for reaching the pipe.</param>
    internal static void Run(string socket, int hostPid, int connectTimeoutMs)
    {
        if (!socket.StartsWith(PipePrefix, StringComparison.OrdinalIgnoreCase) || socket.Length == PipePrefix.Length)
            throw new NativeFailure("INVALID_ARGUMENT", "The app-cast companion needs the Host's named pipe");
        // Reads and writes overlap on the pipe, which a synchronous handle would serialize.
        using var pipe = new NamedPipeClientStream(".", socket.Substring(PipePrefix.Length), PipeDirection.InOut, PipeOptions.Asynchronous);
        pipe.Connect(connectTimeoutMs);
        if (!GetNamedPipeServerProcessId(pipe.SafePipeHandle.DangerousGetHandle(), out var server) || server != hostPid)
            throw new NativeFailure("NATIVE_PROTOCOL", "The app-cast pipe belongs to another process");
        var output = new Output(pipe);
        output.Emit(new JsonObject { ["event"] = "ready", ["protocol"] = 1 });
        // Tells the launcher that the handshake is on the pipe.
        Console.Out.WriteLine("{\"ready\":true}");
        Console.Out.Flush();
        var casts = new Dictionary<string, Cast>(StringComparer.Ordinal);
        using var reader = new StreamReader(pipe, new UTF8Encoding(false));
        try
        {
            while (reader.ReadLine() is { } line)
            {
                string id = "";
                try
                {
                    var command = JsonNode.Parse(line)?.AsObject() ?? throw new FormatException("Expected a command object.");
                    id = Text(command, "id");
                    var op = Text(command, "op");
                    if (op == "resolveWindow")
                    {
                        output.Reply(id, ResolveWindow(command));
                        continue;
                    }
                    var cast = Text(command, "cast");
                    if (op == "stop")
                    {
                        if (casts.TryGetValue(cast, out var running)) { casts.Remove(cast); running.Stop(); }
                        output.Reply(id, new JsonObject());
                        continue;
                    }
                    if (op != "start") throw new FormatException("Unknown helper operation.");
                    // Finished casts leave the table here so that a later start of the same identity is not busy.
                    foreach (var done in casts.Where(entry => entry.Value.Finished).Select(entry => entry.Key).ToList()) casts.Remove(done);
                    if (casts.ContainsKey(cast)) { output.Fail(id, "busy", "This cast is already active."); continue; }
                    casts[cast] = Cast.Start(output, id, cast, command);
                }
                catch (WindowNotFound error) { output.Fail(id, "window-not-found", error.Message); }
                catch (Exception error) when (error is FormatException or InvalidOperationException or ArgumentException or KeyNotFoundException
                    or System.Text.Json.JsonException)
                {
                    output.Fail(id, "invalid-request", error.Message);
                }
            }
        }
        finally
        {
            foreach (var cast in casts.Values) cast.Stop();
        }
    }

    private static JsonObject ResolveWindow(JsonObject command)
    {
        var accessed = WindowHandle(Text(command, "windowId"));
        var minimum = Number(command, "minWindowSize");
        if (minimum <= 0) throw new FormatException("Invalid minimum window size.");
        if (!Win32.IsWindow(accessed)) throw new WindowNotFound();
        var window = PresentationWindow(accessed);
        if (window != 0 && (!Win32.GetWindowRect(window, out var bounds) || bounds.Width < minimum || bounds.Height < minimum)) window = 0;
        return new JsonObject { ["windowId"] = window == 0 ? null : JsonValue.Create(((long)window).ToString(System.Globalization.CultureInfo.InvariantCulture)) };
    }

    // Menus and attached panels have their own top-level window. A captioned window or explicit taskbar window can be
    // an independent workspace even with an owner. Mirrors the app-cast helper's PresentationWindow.h.
    private static nint PresentationWindow(nint accessed)
    {
        if (Win32.GetWindowThreadProcessId(accessed, out var process) == 0) return 0;
        var visited = new HashSet<nint>();
        for (var window = Win32.GetAncestor(accessed, RootAncestor); window != 0 && visited.Add(window);)
        {
            if (Win32.GetWindowThreadProcessId(window, out var current) == 0 || current != process) return 0;
            var style = (long)Win32.GetWindowLongPtr(window, StyleIndex);
            var extended = (long)Win32.GetWindowLongPtr(window, ExtendedStyleIndex);
            if ((extended & AppWindowStyle) != 0 || (style & CaptionStyle) == CaptionStyle) return window;
            var owner = GetWindow(window, OwnerWindow);
            if (!(owner != 0 && (style & PopupStyle) != 0 && (extended & (NoActivateStyle | ToolWindowStyle)) != 0)) return window;
            window = owner;
        }
        return 0;
    }

    // Window identifiers travel as decimal strings: an HWND is 64-bit and does not fit a JSON number.
    private static nint WindowHandle(string value)
        => ulong.TryParse(value, System.Globalization.NumberStyles.None, System.Globalization.CultureInfo.InvariantCulture, out var id)
            ? (nint)(long)id : throw new FormatException("Invalid windowId.");

    private static string Text(JsonObject command, string name)
        => command[name]?.GetValue<string>() is { Length: > 0 } value ? value : throw new FormatException($"Missing {name}.");

    private static double Number(JsonObject command, string name)
        => command[name]?.GetValue<double>() is { } value && !double.IsNaN(value) && !double.IsInfinity(value)
            ? value : throw new FormatException($"Invalid {name}.");

    private sealed class WindowNotFound() : Exception("The selected window is unavailable.");

    // Replies and events from every capture thread share the pipe, one line at a time.
    private sealed class Output(Stream pipe)
    {
        private readonly object gate = new();

        internal void Emit(JsonObject message)
        {
            var line = Encoding.UTF8.GetBytes(message.ToJsonString() + "\n");
            lock (gate)
            {
                pipe.Write(line, 0, line.Length);
                pipe.Flush();
            }
        }

        internal void Reply(string id, JsonObject result) => Emit(new JsonObject { ["id"] = id, ["ok"] = true, ["result"] = result });

        internal void Fail(string id, string code, string message)
            => Emit(new JsonObject { ["id"] = id, ["ok"] = false, ["error"] = new JsonObject { ["code"] = code, ["message"] = message } });
    }

    // One window's capture thread, started by a start command and ended by stop, the window closing or the pipe closing.
    private sealed class Cast
    {
        private readonly Output output;
        private readonly string cast;
        private readonly nint window;
        private readonly uint process;
        private readonly TimeSpan interval;
        private readonly ManualResetEvent wake = new(false);
        private readonly Thread thread;
        private volatile bool cancelled;
        private Win32.Rect reported;
        // The capture thread's own Direct3D device for redirection surfaces.
        private readonly LegacyWindowCapture.SurfaceReader surfaces = new();
        // The pixels of the picture last sent, at the window's size.
        private byte[]? shown;
        private Win32.Rect shownSize;
        // DWM's update counter of the window when it was last read, and when that was.
        private ulong? readUpdate;
        private DateTime readAt;

        private Cast(Output output, string cast, nint window, uint process, double frameRate, Win32.Rect size)
        {
            this.output = output;
            this.cast = cast;
            this.window = window;
            this.process = process;
            interval = TimeSpan.FromSeconds(1 / frameRate);
            reported = size;
            thread = new Thread(Loop) { IsBackground = true, Name = "app-cast " + cast };
        }

        internal bool Finished => !thread.IsAlive;

        // Replies to the start command: the window's title and size, or why it cannot be shown.
        internal static Cast Start(Output output, string id, string cast, JsonObject command)
        {
            var window = WindowHandle(Text(command, "windowId"));
            var frameRate = Number(command, "frameRate");
            if (frameRate <= 0) throw new FormatException("Invalid capture configuration.");
            if (Win32.GetWindowThreadProcessId(window, out var process) == 0 || process == 0 || !Size(window, out var size))
                throw new WindowNotFound();
            var started = new Cast(output, cast, window, process, frameRate, size);
            output.Reply(id, new JsonObject { ["title"] = Title(window), ["width"] = size.Width, ["height"] = size.Height });
            started.thread.Start();
            return started;
        }

        internal void Stop()
        {
            cancelled = true;
            wake.Set();
            // PrintWindow waits for the window's own thread; a hung application must not hold the companion.
            thread.Join(TimeSpan.FromSeconds(2));
        }

        private bool Current => Win32.GetWindowThreadProcessId(window, out var owner) != 0 && owner == process;

        private void Loop()
        {
            var next = DateTime.UtcNow;
            try
            {
                while (!cancelled)
                {
                    if (!Current)
                    {
                        output.Emit(new JsonObject { ["event"] = "ended", ["cast"] = cast, ["reason"] = "window-closed" });
                        return;
                    }
                    try { Capture(); }
                    catch (OperationCanceledException) { return; }
                    // A picture that cannot be read now keeps the last one on the panel; the next tick tries again.
                    catch (Exception error) when (error is not (IOException or ObjectDisposedException or OutOfMemoryException))
                    {
                        Console.Error.WriteLine($"NATIVE_CAPTURE: preview frame failed: {error.Message}");
                    }
                    next += interval;
                    var now = DateTime.UtcNow;
                    if (next < now) next = now;
                    wake.WaitOne(next - now);
                }
            }
            // The Host closed the pipe; the reader stops every capture.
            catch (Exception error) when (error is IOException or ObjectDisposedException) { }
            finally { surfaces.Dispose(); }
        }

        private void Capture()
        {
            if (Win32.IsIconic(window) || !LegacyWindowCapture.Bounds(window, out var bounds)) return;
            if (bounds.Width != reported.Width || bounds.Height != reported.Height)
            {
                reported = bounds;
                output.Emit(new JsonObject { ["event"] = "resized", ["cast"] = cast, ["width"] = bounds.Width, ["height"] = bounds.Height });
            }
            var sameSize = shown is not null && shownSize.Width == bounds.Width && shownSize.Height == bounds.Height;
            // Reading a window costs tens of milliseconds, mostly the copy from the GPU. A window whose surface DWM has not
            // updated is left alone, apart from a read now and then in case its counter misses a change.
            var update = LegacyWindowCapture.SurfaceUpdate(window);
            var now = DateTime.UtcNow;
            if (sameSize && update is not null && update == readUpdate && now - readAt < Recheck) return;
            var pixels = LegacyWindowCapture.Pixels(window, bounds, () => { if (cancelled) throw new OperationCanceledException(); }, out var source, surfaces);
            if (pixels is null) return;
            // The counter does not follow what only the screen shows, such as OpenGL drawing: such a window is read on
            // every tick while the screen supplies it.
            readUpdate = source.StartsWith("screen", StringComparison.Ordinal) ? null : update;
            readAt = now;
            // An unchanged window sends nothing; the panel keeps showing the same picture.
            if (sameSize && ((ReadOnlySpan<byte>)shown!).SequenceEqual(pixels)) return;
            var scale = Math.Min(1, (double)MaxEdge / Math.Max(bounds.Width, bounds.Height));
            int width = Math.Max(1, (int)Math.Round(bounds.Width * scale)), height = Math.Max(1, (int)Math.Round(bounds.Height * scale));
            using var picture = LegacyWindowCapture.ToBitmap(scale < 1 ? Shrink(pixels, bounds.Width, bounds.Height, width, height) : pixels, width, height);
            using var jpeg = new MemoryStream();
            using (var parameters = new EncoderParameters(1))
            {
                parameters.Param[0] = new EncoderParameter(System.Drawing.Imaging.Encoder.Quality, JpegQuality);
                picture.Save(jpeg, JpegCodec, parameters);
            }
            if (cancelled) return;
            output.Emit(new JsonObject
            {
                ["event"] = "frame", ["cast"] = cast, ["width"] = width, ["height"] = height,
                ["data"] = Convert.ToBase64String(jpeg.GetBuffer(), 0, (int)jpeg.Length),
            });
            shown = pixels;
            shownSize = bounds;
        }

        // Averages the source pixels under each target pixel: a box filter, which keeps text legible when it shrinks.
        private static unsafe byte[] Shrink(byte[] source, int width, int height, int targetWidth, int targetHeight)
        {
            var target = new byte[checked(targetWidth * targetHeight * 4)];
            var columns = new int[targetWidth + 1];
            for (var x = 0; x <= targetWidth; x++) columns[x] = (int)((long)x * width / targetWidth);
            var sums = new int[targetWidth * 3];
            fixed (byte* from = source, to = target)
            fixed (int* total = sums, edge = columns)
            {
                for (var y = 0; y < targetHeight; y++)
                {
                    int top = (int)((long)y * height / targetHeight), bottom = Math.Max(top + 1, (int)((long)(y + 1) * height / targetHeight));
                    Array.Clear(sums, 0, sums.Length);
                    for (var row = top; row < bottom; row++)
                    {
                        var line = from + (long)row * width * 4;
                        for (var x = 0; x < targetWidth; x++)
                        {
                            int blue = 0, green = 0, red = 0;
                            for (var pixel = line + edge[x] * 4; pixel < line + edge[x + 1] * 4; pixel += 4)
                            {
                                blue += pixel[0];
                                green += pixel[1];
                                red += pixel[2];
                            }
                            total[x * 3] += blue;
                            total[x * 3 + 1] += green;
                            total[x * 3 + 2] += red;
                        }
                    }
                    var destination = to + (long)y * targetWidth * 4;
                    for (var x = 0; x < targetWidth; x++)
                    {
                        var count = (bottom - top) * (edge[x + 1] - edge[x]);
                        destination[x * 4] = (byte)(total[x * 3] / count);
                        destination[x * 4 + 1] = (byte)(total[x * 3 + 1] / count);
                        destination[x * 4 + 2] = (byte)(total[x * 3 + 2] / count);
                        destination[x * 4 + 3] = 255;
                    }
                }
            }
            return target;
        }

        // The size on the screen, or the restored size of a minimized window.
        private static bool Size(nint window, out Win32.Rect size)
        {
            if (!Win32.IsIconic(window) && LegacyWindowCapture.Bounds(window, out size)) return true;
            var placement = new WindowPlacement { Length = Marshal.SizeOf<WindowPlacement>() };
            size = GetWindowPlacement(window, ref placement) ? placement.Normal : default;
            return size.Width > 0 && size.Height > 0;
        }

        // Display text stays far below the Host's line limit.
        private static string Title(nint window)
        {
            var title = new StringBuilder(1025);
            var length = Math.Max(0, Win32.GetWindowText(window, title, title.Capacity));
            var text = title.ToString(0, Math.Min(length, 1024));
            // A cut inside a surrogate pair would otherwise encode as U+FFFD.
            return text.Length > 0 && char.IsHighSurrogate(text[text.Length - 1]) ? text.Substring(0, text.Length - 1) : text;
        }
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct WindowPlacement
    {
        internal int Length;
        internal int Flags, ShowCommand;
        internal Win32.Point Minimum, Maximum;
        internal Win32.Rect Normal;
    }

    private const uint RootAncestor = 2;
    private const uint OwnerWindow = 4;
    private const int StyleIndex = -16;
    private const int ExtendedStyleIndex = -20;
    private const long CaptionStyle = 0x00C00000;
    private const long PopupStyle = 0x80000000;
    private const long AppWindowStyle = 0x00040000;
    private const long NoActivateStyle = 0x08000000;
    private const long ToolWindowStyle = 0x00000080;

    [DllImport("user32.dll")] private static extern nint GetWindow(nint window, uint command);
    [DllImport("user32.dll")] [return: MarshalAs(UnmanagedType.Bool)] private static extern bool GetWindowPlacement(nint window, ref WindowPlacement placement);
    [DllImport("kernel32.dll", SetLastError = true)] [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool GetNamedPipeServerProcessId(nint pipe, out uint processId);
}
