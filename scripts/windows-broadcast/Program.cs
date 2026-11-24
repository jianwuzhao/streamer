using System;
using System.Drawing;
using System.IO;
using System.Text;
using System.Threading.Tasks;
using System.Windows.Forms;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.WinForms;

internal static class Program
{
    [STAThread]
    private static int Main(string[] args)
    {
        Console.SetOut(new StreamWriter(Console.OpenStandardOutput(), new UTF8Encoding(false)) { AutoFlush = true });
        Uri address;
        if (args.Length != 1 || !Uri.TryCreate(Console.ReadLine(), UriKind.Absolute, out address) ||
            address.Scheme != Uri.UriSchemeHttp || address.Host != "127.0.0.1" ||
            address.UserInfo.Length != 0 || address.AbsolutePath != "/")
            return 2;

        Application.EnableVisualStyles();
        using (var window = new StageWindow(address, args[0]))
        {
            Application.Run(window);
            return window.ExitCode;
        }
    }
}

internal sealed class StageWindow : Form
{
    private readonly Uri address;
    private readonly string profile;
    private readonly WebView2 view = new WebView2 { Dock = DockStyle.Fill };
    private bool ready;
    private string layout;
    public int ExitCode { get; private set; }

    public StageWindow(Uri address, string profile)
    {
        this.address = address;
        this.profile = profile;
        Text = "大肥鱼直播画面";
        BackColor = Color.FromArgb(23, 48, 71);
        StartPosition = FormStartPosition.Manual;
        Controls.Add(view);
        ResizeStage(address.Query.EndsWith("&layout=landscape", StringComparison.Ordinal) ? "landscape" : "portrait");
        Shown += OpenStage;
    }

    private async void OpenStage(object sender, EventArgs args)
    {
        _ = Task.Run(ReadCommands);
        try
        {
            var environment = await CoreWebView2Environment.CreateAsync(null, profile);
            if (IsDisposed) return;
            await view.EnsureCoreWebView2Async(environment);
            if (IsDisposed) return;
            var browser = view.CoreWebView2;
            browser.Settings.AreDevToolsEnabled = false;
            browser.Settings.AreDefaultContextMenusEnabled = false;
            browser.Settings.AreBrowserAcceleratorKeysEnabled = false;
            browser.NavigationStarting += (_, ev) => ev.Cancel = !IsStage(ev.Uri);
            browser.NewWindowRequested += (_, ev) => ev.Handled = true;
            browser.DownloadStarting += (_, ev) => ev.Cancel = true;
            browser.NavigationCompleted += (_, ev) => { if (!ev.IsSuccess) Fail("Navigation: " + ev.WebErrorStatus); };
            browser.ProcessFailed += (_, ev) => {
                if (ev.ProcessFailedKind == CoreWebView2ProcessFailedKind.BrowserProcessExited ||
                    ev.ProcessFailedKind == CoreWebView2ProcessFailedKind.RenderProcessExited)
                    Fail("Process: " + ev.ProcessFailedKind);
            };
            browser.WebMessageReceived += (_, ev) =>
            {
                if (!IsStage(ev.Source)) return;
                var message = ev.TryGetWebMessageAsString();
                if (message == "ready" && !ready)
                {
                    ready = true;
                    Console.WriteLine("ready");
                    Console.Out.Flush();
                }
                if (message == "layout:landscape") ResizeStage("landscape");
                if (message == "layout:portrait") ResizeStage("portrait");
            };
            browser.Navigate(address.AbsoluteUri);
        }
        catch (Exception error)
        {
            if (!IsDisposed) Fail(error.Message);
        }
    }

    private bool IsStage(string uri)
    {
        Uri parsed;
        return Uri.TryCreate(uri, UriKind.Absolute, out parsed) &&
            string.Equals(parsed.AbsoluteUri, address.AbsoluteUri, StringComparison.Ordinal);
    }

    private void ReadCommands()
    {
        try
        {
            string command;
            while ((command = Console.ReadLine()) != null)
                if (command == "show")
                    BeginInvoke((Action)(() => {
                        if (WindowState == FormWindowState.Minimized) WindowState = FormWindowState.Normal;
                        Activate();
                    }));
        }
        catch (InvalidOperationException) { return; }
        finally
        {
            try { BeginInvoke((Action)Close); } catch (InvalidOperationException) { }
        }
    }

    private void ResizeStage(string next)
    {
        if (layout == next) return;
        layout = next;
        var area = Screen.FromControl(this).WorkingArea;
        int w = layout == "landscape" ? 16 : 9;
        int h = layout == "landscape" ? 9 : 16;
        var frame = SizeFromClientSize(Size.Empty);
        int unit = Math.Max(1, Math.Min(80, Math.Min((area.Width - frame.Width - 16) / w, (area.Height - frame.Height - 16) / h)));
        WindowState = FormWindowState.Normal;
        ClientSize = new Size(unit * w, unit * h);
        Location = new Point(area.Right - Width - 8, area.Top + 8);
    }

    private void Fail(string reason)
    {
        Console.Error.WriteLine(reason);
        ExitCode = 1;
        Close();
    }
}
