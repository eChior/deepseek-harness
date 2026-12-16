// Windows 7 has no shell:AppsFolder. Its Start menu shortcuts name the installed desktop applications instead: each one
// that starts an .exe becomes an application whose ID is the executable's canonical path, which is also the ID that
// windows of that executable get on Windows 7 (no process there has a package identity).
using System.Runtime.InteropServices;
using System.Runtime.InteropServices.ComTypes;
using System.Text;
using DeepSeek.Cua.Protocol;

namespace DeepSeek.Cua.Windows;

internal static class StartMenuCatalog
{
    // Runs on the STA dispatcher: Shell links are apartment-threaded COM objects.
    internal static ShellCatalog Read(RequestContext context)
    {
        var applications = new List<ShellApplication>();
        var omitted = 0;
        foreach (var folder in new[] { Environment.SpecialFolder.Programs, Environment.SpecialFolder.CommonPrograms })
        {
            var root = Environment.GetFolderPath(folder);
            if (string.IsNullOrEmpty(root)) continue;
            foreach (var link in Shortcuts(root, context))
            {
                var path = Target(link);
                if (path is null) { omitted++; continue; }
                applications.Add(new(path, DisplayName(link), HasShellName: true));
            }
        }
        context.Check();
        return new(applications.ToArray(), omitted);
    }

    /// <summary>Returns the canonical form of an executable path, or the path itself when it cannot be opened.</summary>
    internal static string Canonical(string path)
    {
        try { return Applications.CanonicalPath(path); }
        catch (Exception error) when (error is NativeFailure or IOException or UnauthorizedAccessException or ArgumentException or NotSupportedException)
        {
            return path;
        }
    }

    private static IEnumerable<string> Shortcuts(string root, RequestContext context)
    {
        var pending = new Stack<string>();
        pending.Push(root);
        while (pending.Count > 0)
        {
            context.Check();
            var directory = pending.Pop();
            string[] files, directories;
            try { files = Directory.GetFiles(directory, "*.lnk"); directories = Directory.GetDirectories(directory); }
            catch (Exception error) when (error is IOException or UnauthorizedAccessException) { continue; }
            foreach (var file in files) yield return file;
            foreach (var child in directories) pending.Push(child);
        }
    }

    private static string? Target(string link)
    {
        // An advertised (Windows Installer) shortcut, such as Office's, stores a product, feature and usually a
        // component instead of a path; its IShellLink path is an icon file under %windir%\Installer that may itself be
        // an .exe. Without a component (AutoCAD 2007's omit it) only MsiProvideComponentFromDescriptor could find the
        // executable, and it may start an installer repair, so such shortcuts are left out.
        var path = InstallerPath(link) ?? LinkPath(link);
        if (string.IsNullOrEmpty(path)) return null;
        path = Environment.ExpandEnvironmentVariables(path!);
        // Shortcuts to documents, folders and help files are common; skipping them here keeps ResolveExecutable's
        // exceptions, which the helper's log records as first-chance exceptions, for real executables.
        if (!string.Equals(Path.GetExtension(path), ".exe", StringComparison.OrdinalIgnoreCase) || !File.Exists(path)) return null;
        try
        {
            var resolved = Applications.ResolveExecutable(path);
            return resolved.StartsWith(InstallerCache, StringComparison.OrdinalIgnoreCase) ? null : resolved;
        }
        catch (Exception error) when (error is NativeFailure or IOException) { return null; }
    }

    private static readonly string InstallerCache = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.Windows), "Installer") + @"\";

    private static string? InstallerPath(string link)
    {
        StringBuilder product = new(39), feature = new(39), component = new(39);
        // Needs a single-threaded apartment (ERROR_INSTALL_FAILURE otherwise); Read runs on the STA dispatcher.
        if (MsiGetShortcutTarget(link, product, feature, component) != 0 || component.Length == 0) return null;
        var length = 32768;
        var path = new StringBuilder(length);
        var state = MsiGetComponentPath(product.ToString(), component.ToString(), path, ref length);
        return state is InstallStateLocal or InstallStateSource && path.Length > 0 ? path.ToString() : null;
    }

    private static string? LinkPath(string link)
    {
        object? instance = null;
        try
        {
            instance = new ShellLink();
            ((IPersistFile)instance).Load(link, 0);
            var path = new StringBuilder(32768);
            return ((IShellLink)instance).GetPath(path, path.Capacity, 0, 0) == 0 && path.Length > 0 ? path.ToString() : null;
        }
        catch (Exception error) when (error is COMException or IOException or UnauthorizedAccessException or InvalidCastException)
        {
            return null;
        }
        finally { if (instance is not null) Marshal.FinalReleaseComObject(instance); }
    }

    // The Shell's display name is localized (desktop.ini) and omits the .lnk extension.
    private static string DisplayName(string link)
    {
        var info = new FileInformation();
        var found = SHGetFileInfo(link, 0, ref info, (uint)Marshal.SizeOf<FileInformation>(), DisplayNameFlag) != 0;
        return found && !string.IsNullOrWhiteSpace(info.DisplayName) ? info.DisplayName : Path.GetFileNameWithoutExtension(link);
    }

    private const int InstallStateLocal = 3;
    private const int InstallStateSource = 4;
    private const uint DisplayNameFlag = 0x200;

    [ComImport, Guid("00021401-0000-0000-C000-000000000046")]
    private class ShellLink { }

    [ComImport, Guid("000214F9-0000-0000-C000-000000000046"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    private interface IShellLink
    {
        // Only the first method of IShellLinkW is called; the rest of the vtable follows it.
        [PreserveSig] int GetPath([Out, MarshalAs(UnmanagedType.LPWStr)] StringBuilder file, int capacity, nint findData, uint flags);
    }

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    private struct FileInformation
    {
        internal nint Icon;
        internal int IconIndex;
        internal uint Attributes;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 260)] internal string DisplayName;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 80)] internal string TypeName;
    }

    [DllImport("msi.dll", EntryPoint = "MsiGetShortcutTargetW", CharSet = CharSet.Unicode)]
    private static extern uint MsiGetShortcutTarget(string shortcut, StringBuilder product, StringBuilder feature, StringBuilder component);
    [DllImport("msi.dll", EntryPoint = "MsiGetComponentPathW", CharSet = CharSet.Unicode)]
    private static extern int MsiGetComponentPath(string product, string component, StringBuilder path, ref int length);
    [DllImport("shell32.dll", EntryPoint = "SHGetFileInfoW", CharSet = CharSet.Unicode)]
    private static extern nint SHGetFileInfo(string path, uint attributes, ref FileInformation info, uint size, uint flags);
}
