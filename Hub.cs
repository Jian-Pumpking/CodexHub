using System;
using System.Linq;
using System.IO;
using System.Text;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Windows.Forms;
using System.Collections.Generic;
using System.Diagnostics;
using System.Management;
using System.Runtime.InteropServices;
using Microsoft.Win32;

[assembly: System.Reflection.AssemblyVersion("1.0.0.0")]
[assembly: System.Reflection.AssemblyProduct("Codex Hub")]
class Hub : Form
{
    const string Title = "Codex Hub";
    static string home = Environment.GetFolderPath(Environment.SpecialFolder.UserProfile), local = Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), root = Path.Combine(local, "CodexProfiles", "Hub"), second = home + @"\.codex-second", web = local + @"\CodexProfiles\Second\web-data", alias = local + @"\Microsoft\WindowsApps\OpenAI.Codex_2p2nqsd0c76g0\chatgpt-desktop.exe";
    static string prefs = Path.Combine(root, "settings.txt"), dir = AppDomain.CurrentDomain.BaseDirectory;
    [DllImport("user32.dll")]
    static extern bool SetProcessDPIAware();
    [DllImport("user32.dll")]
    static extern bool RegisterHotKey(IntPtr h, int id, uint mod, uint key);
    [DllImport("user32.dll")]
    static extern bool UnregisterHotKey(IntPtr h, int id);
    [DllImport("user32.dll")]
    static extern bool SetForegroundWindow(IntPtr h);
    [DllImport("user32.dll")]
    static extern bool ShowWindowAsync(IntPtr h, int cmd);
    [DllImport("user32.dll")]
    static extern bool IsIconic(IntPtr h);
    [DllImport("user32.dll")]
    static extern bool SetWindowPos(IntPtr h, IntPtr after, int x, int y, int w, int ht, uint flags);
    [DllImport("user32.dll")]
    static extern uint GetWindowThreadProcessId(IntPtr h, out int id);
    [DllImport("user32.dll")]
    static extern bool ReleaseCapture();
    [DllImport("user32.dll")]
    static extern IntPtr SendMessage(IntPtr h, int m, int w, int l);
    [DllImport("user32.dll")]
    static extern bool PostMessage(IntPtr h, int m, int w, int l);
    [DllImport("user32.dll")]
    static extern IntPtr FindWindow(string cls, string title);
    [DllImport("kernel32.dll")]
    static extern bool GlobalMemoryStatusEx([In, Out] ulong[] m);
    [DllImport("winsqlite3.dll", CallingConvention = CallingConvention.Cdecl)]
    static extern int sqlite3_open_v2(byte[] path, out IntPtr db, int flags, IntPtr v);
    [DllImport("winsqlite3.dll", CallingConvention = CallingConvention.Cdecl)]
    static extern int sqlite3_close(IntPtr db);
    [DllImport("winsqlite3.dll", CallingConvention = CallingConvention.Cdecl)]
    static extern int sqlite3_exec(IntPtr db, string sql, Callback cb, IntPtr data, IntPtr error);
    [UnmanagedFunctionPointer(CallingConvention.Cdecl)]
    delegate int Callback(IntPtr a, int n, IntPtr row, IntPtr cols);
    static string Str(IntPtr p)
    {
        int n = 0;
        while (Marshal.ReadByte(p, n) != 0)
            n++;
        byte[] b = new byte[n];
        Marshal.Copy(p, b, 0, n);
        return Encoding.UTF8.GetString(b);
    }

    static HashSet<string> Projects(string folder)
    {
        if (!File.Exists(Path.Combine(folder, "state_5.sqlite")))
            return new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        IntPtr db;
        var set = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        int rc = sqlite3_open_v2(Encoding.UTF8.GetBytes(folder + "\\state_5.sqlite\0"), out db, 1, IntPtr.Zero);
        try
        {
            if (rc != 0)
                throw new Exception();
            Callback cb = delegate (IntPtr a, int n, IntPtr r, IntPtr cols)
            {
                string path = Str(Marshal.ReadIntPtr(r, IntPtr.Size));
                set.Add(Str(Marshal.ReadIntPtr(r)) + "\t" + path);
                return 0;
            };
            if (sqlite3_exec(db, "SELECT name,path FROM projects JOIN project_roots ON projects.id=project_id", cb, IntPtr.Zero, IntPtr.Zero) != 0)
                throw new Exception();
            return set;
        }
        finally
        {
            if (db != IntPtr.Zero)
                sqlite3_close(db);
        }
    }

    int count, skills;
    bool shared;
    string detail = "正在检查";
    void Check()
    {
        try
        {
            var a = Projects(home + @"\.codex");
            var b = Projects(second);
            count = a.Intersect(b, StringComparer.OrdinalIgnoreCase).Count();
            var dirs = (Directory.Exists(home + @"\.codex\skills") ? Directory.GetDirectories(home + @"\.codex\skills") : new string[0]).Where(f => !Path.GetFileName(f).StartsWith(".") && File.Exists(f + @"\SKILL.md")).ToArray();
            skills = 0;
            foreach (string f in dirs)
            {
                string k = second + @"\skills\" + Path.GetFileName(f);
                if (File.Exists(k + @"\SKILL.md") && (File.GetAttributes(k) & FileAttributes.ReparsePoint) != 0 && File.ReadAllBytes(f + @"\SKILL.md").SequenceEqual(File.ReadAllBytes(k + @"\SKILL.md")))
                    skills++;
            }

            shared = a.Count > 0 && a.SetEquals(b) && skills == dirs.Length && a.All(x => Directory.Exists(x.Split('\t')[1]));
            detail = (shared ? "本地项目和技能检查通过。" : "请核对以下差异，管理器不会自动修改项目。") + "\n" + String.Join("", a.Except(b, StringComparer.OrdinalIgnoreCase).Select(x => "仅主账号：" + x.Split('\t')[0] + "\n")) + String.Join("", b.Except(a, StringComparer.OrdinalIgnoreCase).Select(x => "仅副账号：" + x.Split('\t')[0] + "\n")) + "\n两边名称及路径相同的项目：" + count + "（主账号 " + a.Count + "，副账号 " + b.Count + "）\n关联且技能说明一致：" + skills + " / " + dirs.Length + "\n\n" + String.Join("\n", a.Select(x => (b.Contains(x) && Directory.Exists(x.Split('\t')[1]) ? "✓  " : "!  ") + x.Replace("\t", "    "))) + "\n\n仅检查本地目录和项目索引，不检查登录、云端或聊天记录。";
        }
        catch
        {
            shared = false;
            count = skills = 0;
            detail = "暂时读不到本地项目或技能目录，请稍后重新检查。";
        }
    }

    class Win
    {
        public int pid;
        public IntPtr handle;
        public bool background;
    }

    Win[] windows = new Win[2];
    bool valid;
    bool busy;
    DateTime[] last =
    {
        DateTime.MinValue,
        DateTime.MinValue
    };
    static Win[] Scan()
    {
        var result = new[]
        {
            new Win(),
            new Win()
        };
        using (var q = new ManagementObjectSearcher("SELECT ProcessId,CommandLine,ExecutablePath FROM Win32_Process WHERE Name='ChatGPT.exe'"))
        using (var list = q.Get())
            foreach (ManagementObject obj in list)
                using (obj)
                {
                    string line = obj["CommandLine"] as string, exe = obj["ExecutablePath"] as string;
                    if (String.IsNullOrEmpty(line) || exe == null || exe.IndexOf(@"\OpenAI.Codex_", StringComparison.OrdinalIgnoreCase) < 0 || line.Contains("--type="))
                        continue;
                    int idx = line.IndexOf(web, StringComparison.OrdinalIgnoreCase) >= 0 ? 1 : 0;
                    if (idx == 0 && line.Contains("--user-data-dir"))
                        continue;
                    try
                    {
                        using (var p = Process.GetProcessById(Convert.ToInt32(obj["ProcessId"])))
                        {
                            if (p.SessionId != session)
                                continue;
                            var h = p.MainWindowHandle;
                            if (result[idx].handle == IntPtr.Zero)
                                result[idx] = new Win
                                {
                                    pid = p.Id,
                                    handle = h,
                                    background = h == IntPtr.Zero
                                };
                        }
                    }
                    catch (ArgumentException)
                    {
                    }
                }

        return result;
    }

    static int session = Process.GetCurrentProcess().SessionId;
    bool Live(int i)
    {
        if (!valid || windows[i].handle == IntPtr.Zero)
            return false;
        int id;
        return GetWindowThreadProcessId(windows[i].handle, out id) != 0 && id == windows[i].pid;
    }

    int pending = -1;
    DateTime until;
    string note = "";
    DateTime noteEnd;
    void Info(string t)
    {
        note = t;
        noteEnd = DateTime.Now.AddSeconds(5);
        Invalidate();
    }

    void RefreshState()
    {
        if (busy)
            return;
        busy = true;
        System.Threading.Tasks.Task.Factory.StartNew(() =>
        {
            try
            {
                return Scan();
            }
            catch
            {
                return null;
            }
        }).ContinueWith(t =>
        {
            busy = false;
            valid = t.Result != null;
            if (exiting || IsDisposed)
                return;
            if (valid)
                windows = t.Result;
            if (strip.Visible)
                strip.Invalidate();
            if (autoOpen && valid)
            {
                autoOpen = false;
                if (Live(0) || Live(1))
                {
                    LayoutNow(Live(0) ? 0 : 1, false);
                    return;
                }

                Run(0);
                return;
            }

            if (pending >= 0 && valid)
            {
                int p = pending;
                if ((p < 2 && Live(p)) || (p >= 2 && Live(0) && Live(1)))
                {
                    pending = -1;
                    ActivatePair(p);
                }
                else if (DateTime.Now > until)
                {
                    pending = -1;
                    Tell("启动超时，请检查登录状态");
                }
            }

            Invalidate();
        }, System.Threading.Tasks.TaskScheduler.FromCurrentSynchronizationContext());
    }

    void Launch(int i)
    {
        if (Live(i) || (DateTime.Now - last[i]).TotalSeconds < 15)
            return;
        if (i == 0)
        {
            if (!Directory.Exists(local + @"\Microsoft\WindowsApps\OpenAI.Codex_2p2nqsd0c76g0") && !File.Exists(alias))
                throw new Exception("请先安装兼容的官方桌面应用并检查执行别名。");
            Process.Start("explorer.exe", @"shell:AppsFolder\OpenAI.Codex_2p2nqsd0c76g0!App");
        }
        else
        {
            if (!File.Exists(alias))
                throw new Exception("未找到桌面版入口，请检查官方应用及 Windows 应用执行别名。");
            Directory.CreateDirectory(second);
            Directory.CreateDirectory(web);
            string work = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.MyDocuments), "ChatGPT", "second");
            Directory.CreateDirectory(work);
            var pi = new ProcessStartInfo(alias, "--user-data-dir=\"" + web + "\"");
            pi.UseShellExecute = false;
            pi.WorkingDirectory = work;
            pi.EnvironmentVariables["CODEX_HOME"] = second;
            pi.EnvironmentVariables["CODEX_ELECTRON_USER_DATA_PATH"] = web;
            Process.Start(pi);
        }

        last[i] = DateTime.Now;
    }

    void Run(int p)
    {
        autoOpen = false;
        if (!Visible && layout == 0)
            ShowPanel();
        if (!valid)
        {
            RefreshState();
            Tell("正在识别窗口，请稍后重试");
            return;
        }

        try
        {
            if (p != 1)
                Launch(0);
            if (p != 0)
                Launch(1);
            pending = p;
            until = DateTime.Now.AddSeconds(45);
            if ((p < 2 && Live(p)) || (p >= 2 && Live(0) && Live(1)))
            {
                pending = -1;
                ActivatePair(p);
            }
            else
            {
                Tell("正在打开工作窗口…");
                RefreshState();
            }
        }
        catch (Exception e)
        {
            pending = -1;
            MessageBox.Show(e.Message, Title);
        }
    }

    // Both instances retain their own top-level windows and account data.
    [StructLayout(LayoutKind.Sequential)]
    struct RectI
    {
        public int L, T, R, B;
        public Rectangle Rect
        {
            get
            {
                return Rectangle.FromLTRB(L, T, R, B);
            }
        }
    }

    [StructLayout(LayoutKind.Sequential)]
    struct Place
    {
        public int length, flags, show;
        public Point min, max;
        public RectI normal;
    }

    [DllImport("user32.dll")]
    static extern bool GetWindowPlacement(IntPtr h, ref Place wp);
    [DllImport("user32.dll")]
    static extern bool SetWindowPlacement(IntPtr h, ref Place wp);
    [DllImport("user32.dll")]
    static extern bool GetWindowRect(IntPtr h, out RectI rect);
    [DllImport("user32.dll")]
    static extern bool IsZoomed(IntPtr h);
    [DllImport("user32.dll")]
    static extern IntPtr GetForegroundWindow();
    [DllImport("dwmapi.dll")]
    static extern int DwmGetWindowAttribute(IntPtr h, int attr, out RectI box, int bytes);
    [DllImport("user32.dll")]
    static extern bool ShowWindow(IntPtr h, int cmd);
    class Saved
    {
        public int pid;
        public Place pos;
    }

    Dictionary<IntPtr, Saved> original = new Dictionary<IntPtr, Saved>();
    TabBar strip;
    int active = 0, layout = 0;
    bool autoOpen = false;
    Rectangle area;
    int barHeight;
    string notice = "";
    DateTime noticeExpiry;
    System.Windows.Forms.Timer watch = new System.Windows.Forms.Timer();
    static Rectangle Frame(IntPtr h)
    {
        RectI b;
        if (DwmGetWindowAttribute(h, 9, out b, 16) == 0 && b.R > b.L)
            return b.Rect;
        GetWindowRect(h, out b);
        return b.Rect;
    }

    void Remember(int i)
    {
        if (!Live(i))
            return;
        IntPtr h = windows[i].handle;
        if (original.ContainsKey(h) && original[h].pid == windows[i].pid)
            return;
        var pos = new Place
        {
            length = Marshal.SizeOf(typeof(Place))
        };
        if (GetWindowPlacement(h, ref pos))
            original[h] = new Saved
            {
                pid = windows[i].pid,
                pos = pos
            };
    }

    void RestoreAll(bool openHub)
    {
        layout = 0;
        pending = -1;
        requested = -1;
        autoOpen = false;
        watch.Stop();
        if (strip != null)
            strip.Hide();
        foreach (var pair in original)
        {
            int pid;
            var pos = pair.Value.pos;
            if (GetWindowThreadProcessId(pair.Key, out pid) != 0 && pid == pair.Value.pid)
                SetWindowPlacement(pair.Key, ref pos);
        }

        original.Clear();
        if (openHub)
            ShowPanel();
    }

    void ShowPanel()
    {
        WindowState = FormWindowState.Normal;
        Show();
        Activate();
        RefreshState();
        Invalidate();
    }

    void Tell(string s)
    {
        notice = s;
        noticeExpiry = DateTime.Now.AddSeconds(5);
        if (strip != null)
            strip.Invalidate();
        Info(s);
    }

    void MoveFrame(int i, Rectangle r, bool front)
    {
        if (!Live(i))
            return;
        Remember(i);
        IntPtr h = windows[i].handle;
        if (!original.ContainsKey(h))
            return;
        if (IsIconic(h) || IsZoomed(h))
            ShowWindow(h, 9);
        RectI raw;
        GetWindowRect(h, out raw);
        Rectangle f = Frame(h);
        int l = Math.Max(0, Math.Min(32, f.Left - raw.L)), t = Math.Max(0, Math.Min(32, f.Top - raw.T));
        int b = Math.Max(0, Math.Min(32, raw.B - f.Bottom)), rr = Math.Max(0, Math.Min(32, raw.R - f.Right));
        if (f == r)
        {
            if (front)
                SetWindowPos(h, IntPtr.Zero, 0, 0, 0, 0, 0x13);
            return;
        }

        if (!SetWindowPos(h, IntPtr.Zero, r.Left - l, r.Top - t, r.Width + l + rr, r.Height + t + b, (uint)(front ? 0x50 : 0x54)))
            Tell("窗口暂时没有响应");
    }

    void RaiseStrip()
    {
        if (strip.WindowState != FormWindowState.Normal)
            strip.WindowState = FormWindowState.Normal;
        if (!strip.Visible)
            strip.Show();
        SetWindowPos(strip.Handle, IntPtr.Zero, area.Left, area.Top, area.Width, barHeight, 0x50);
        strip.Invalidate();
    }

    int requested = -1;
    void FocusAccount(int i)
    {
        requested = i;
        SetForegroundWindow(windows[i].handle);
        if (GetForegroundWindow() == windows[i].handle)
            requested = -1;
        strip.Invalidate();
    }

    void LayoutNow(int i, bool split)
    {
        if (!Live(i))
            return;
        if (layout == 0)
        {
            area = Screen.FromControl(this).WorkingArea;
            wasClient = false;
        }

        if (!Screen.AllScreens.Any(s => s.WorkingArea == area))
            area = Screen.FromHandle(windows[i].handle).WorkingArea;
        active = i;
        layout = split ? 2 : 1;
        barHeight = (int)Math.Round(44 * scale);
        var r = new Rectangle(area.X, area.Y + barHeight, area.Width, area.Height - barHeight);
        int gap = (int)Math.Round(6 * scale), half = (r.Width - gap) / 2;
        if (split && half < 480 * scale)
        {
            layout = 1;
            Tell("屏幕较窄，已使用标签模式");
        }

        for (int j = 0; j < 2; j++)
        {
            int n = j == 0 ? 1 - i : i;
            if (!Live(n) || (n != i && layout == 1 && IsIconic(windows[n].handle)))
                continue;
            var target = layout == 1 ? r : new Rectangle(r.X + n * (half + gap), r.Y, n == 0 ? half : r.Width - half - gap, r.Height);
            MoveFrame(n, target, n == i || layout == 2);
        }

        if (layout == 2 && Live(0) && Live(1) && Frame(windows[0].handle).Right > Frame(windows[1].handle).Left + 2)
        {
            Tell("窗口最小宽度过大，已恢复标签模式");
            LayoutNow(i, false);
            return;
        }

        if (Visible)
            Hide();
        RaiseStrip();
        FocusAccount(i);
        watch.Start();
    }

    void Observe()
    {
        if (layout == 0 || !valid || strip.IsDisposed)
            return;
        IntPtr h = GetForegroundWindow();
        if (!Live(0) && !Live(1) && pending < 0)
        {
            RestoreAll(false);
            return;
        }

        if (!Live(active) && Live(1 - active))
        {
            active = 1 - active;
            strip.Invalidate();
        }

        int n = Live(0) && h == windows[0].handle ? 0 : Live(1) && h == windows[1].handle ? 1 : -1;
        if (h == strip.Handle && strip.WindowState == FormWindowState.Normal && !Visible && (menu == null || !menu.Visible) && Control.MouseButtons == MouseButtons.None)
        {
            if (Live(active))
            {
                if (IsIconic(windows[active].handle) || IsZoomed(windows[active].handle) || !wasClient)
                    LayoutNow(active, layout == 2);
                else
                    SetForegroundWindow(windows[active].handle);
            }

            return;
        }

        if (requested >= 0)
        {
            if (n != requested)
                Tell("未切换焦点，请再点一次账号标签");
            requested = -1;
        }

        if (n >= 0 && !IsIconic(h))
        {
            if (!area.Contains(Screen.FromHandle(h).WorkingArea) || Screen.FromHandle(h).WorkingArea != area)
            {
                area = Screen.FromHandle(h).WorkingArea;
                LayoutNow(n, layout == 2);
                return;
            }

            if (IsZoomed(h))
            {
                wasClient = false;
                return;
            }

            if (n != active)
            {
                active = n;
                strip.Invalidate();
            }

            if (!strip.Visible || !wasClient || strip.WindowState == FormWindowState.Minimized)
                RaiseStrip();
        }

        wasClient = n >= 0;
        if (layout == 2 && (!Live(0) || !Live(1)) && n >= 0)
        {
            LayoutNow(n, false);
            return;
        }

        if (notice != "" && DateTime.Now >= noticeExpiry)
        {
            notice = "";
            strip.Invalidate();
        }
    }

    bool wasClient;
    void ActivatePair(int p)
    {
        LayoutNow(p < 2 ? p : active, p == 3);
    }

    void SelectTab(int n)
    {
        if (layout == 1 && Live(n) && !IsIconic(windows[n].handle) && !IsZoomed(windows[n].handle) && strip.Visible && strip.WindowState == FormWindowState.Normal)
        {
            var f = Frame(windows[n].handle);
            if (f.Top == area.Top + barHeight && Math.Abs(f.Width - area.Width) <= 20 && Math.Abs(f.Height - area.Height + barHeight) <= 12)
            {
                active = n;
                pending = -1;
                if (Visible)
                    Hide();
                RaiseStrip();
                SetWindowPos(windows[n].handle, IntPtr.Zero, 0, 0, 0, 0, 0x13);
                FocusAccount(n);
                return;
            }
        }

        if (layout == 2 && Live(n))
        {
            active = n;
            pending = -1;
            if (IsIconic(windows[n].handle))
                ShowWindow(windows[n].handle, 9);
            FocusAccount(n);
            return;
        }

        Run(n);
    }

    void MinimizeWork()
    {
        for (int i = 0; i < 2; i++)
            if (Live(i))
                ShowWindowAsync(windows[i].handle, 6);
        strip.WindowState = FormWindowState.Minimized;
    }

    class TabBar : Form
    {
        Hub a;
        int over = -1;
        public TabBar(Hub owner)
        {
            a = owner;
            FormBorderStyle = FormBorderStyle.None;
            StartPosition = FormStartPosition.Manual;
            AutoScaleMode = AutoScaleMode.None;
            ShowInTaskbar = true;
            DoubleBuffered = true;
            Text = "Codex Hub · 账号标签";
            Icon = a.Icon;
        }

        protected override bool ShowWithoutActivation
        {
            get
            {
                return true;
            }
        }

        protected override CreateParams CreateParams
        {
            get
            {
                var cp = base.CreateParams;
                cp.ExStyle |= 0x40000;
                return cp;
            }
        }

        int W
        {
            get
            {
                return (int)(ClientSize.Width / a.scale);
            }
        }

        int left
        {
            get
            {
                return W >= 870 ? 144 : 48;
            }
        }

        int tabW
        {
            get
            {
                return Math.Max(46, Math.Min(230, (W - left - 285) / 2));
            }
        }

        Rectangle BoxOf(int i)
        {
            if (i < 2)
                return new Rectangle(left + i * tabW, 3, tabW - 4, 41);
            int[] edges =
            {
                -278,
                -184,
                -92,
                -46,
                0
            };
            return new Rectangle(W + edges[i - 2], 3, edges[i - 1] - edges[i - 2], 38);
        }

        int Hit(MouseEventArgs e)
        {
            for (int i = 0; i < 6; i++)
                if (BoxOf(i).Contains((int)(e.X / a.scale), (int)(e.Y / a.scale)))
                    return i;
            return -1;
        }

        protected override void OnMouseMove(MouseEventArgs e)
        {
            int z = Hit(e);
            if (z != over)
            {
                over = z;
                Cursor = z >= 0 ? Cursors.Hand : Cursors.Default;
                Invalidate();
            }
        }

        protected override void OnMouseLeave(EventArgs e)
        {
            over = -1;
            Invalidate();
        }

        protected override void OnMouseClick(MouseEventArgs e)
        {
            if (e.Button == MouseButtons.Right)
            {
                a.menu.Show(Cursor.Position);
                return;
            }

            int i = Hit(e);
            if (i < 2 && i >= 0)
                a.SelectTab(i);
            else if (i == 2)
            {
                if (a.layout == 2)
                    a.Run(a.active);
                else
                    a.Run(3);
            }
            else if (i == 3)
                a.RestoreAll(true);
            else if (i == 4)
                a.ShowPanel();
            else if (i == 5)
                a.MinimizeWork();
        }

        protected override void OnResize(EventArgs e)
        {
            base.OnResize(e);
            if (a != null && a.layout != 0 && WindowState == FormWindowState.Minimized)
                for (int i = 0; i < 2; i++)
                    if (a.Live(i))
                        ShowWindowAsync(a.windows[i].handle, 6);
        }

        protected override void OnFormClosing(FormClosingEventArgs e)
        {
            if (!a.exiting && e.CloseReason == CloseReason.UserClosing)
            {
                e.Cancel = true;
                a.RestoreAll(false);
            }

            base.OnFormClosing(e);
        }

        protected override void OnPaint(PaintEventArgs e)
        {
            Render(e.Graphics, a.scale);
        }

        public void Render(Graphics g, float factor)
        {
            g.Clear(C(a.dark ? "10141C" : "E9EEF7"));
            g.ScaleTransform(factor, factor);
            g.SmoothingMode = SmoothingMode.AntiAlias;
            g.TextRenderingHint = System.Drawing.Text.TextRenderingHint.ClearTypeGridFit;
            Logo(g, 12, 9, 26);
            if (W >= 870)
                a.TextAt(g, "Codex Hub", 44, 0, 100, 44, 15, a.fg, true, false, "Segoe UI");
            for (int i = 0; i < 2; i++)
            {
                var b = BoxOf(i);
                bool on = a.active == i;
                string color = i == 0 ? (a.dark ? "6298FF" : "2558CD") : (a.dark ? "37D5B6" : "007C70");
                string fill = on ? (a.dark ? (i == 0 ? "1B3157" : "113B3B") : "FFFFFF") : over == i ? a.line : a.button;
                Box(g, b.X, 5, b.Width, 38, 8, fill, fill, null);
                Box(g, b.X + 11, 12, 23, 23, 6, i == 0 ? "467EFF" : "08A797", i == 0 ? "2050CC" : "007772", null);
                a.TextAt(g, i == 0 ? "A" : "B", b.X + 11, 11, 23, 23, 14, "FFFFFF", true, true, "Segoe UI");
                string name = i == 0 ? "主账号" : "副账号";
                if (!a.Live(i))
                    name += " · 打开";
                if (a.pending == i)
                    name = "启动中…";
                if (b.Width > 91)
                    a.TextAt(g, name, b.X + 40, 3, b.Width - 42, 40, 14, on ? a.fg : a.mut, true);
                if (b.Width >= 202 && a.Live(i))
                    a.TextAt(g, "Ctrl+Alt+" + (i + 1), b.Right - 80, 4, 77, 40, 12, a.mut, false, true, "Segoe UI");
                if (on)
                    using (var brush = new SolidBrush(C(color)))
                        g.FillRectangle(brush, b.X + 4, 41, b.Width - 8, 3);
            }

            int s = left + tabW * 2, room = W - 282 - s;
            if (room > 165)
                a.TextAt(g, a.notice != "" ? a.notice : a.layout == 2 ? "左右并排" : "单窗切换", s + 5, 1, room - 10, 43, 13, a.mut, false, true);
            for (int i = 2; i <= 5; i++)
            {
                var b = BoxOf(i);
                if (over == i)
                    Box(g, b.X, 6, b.Width - 2, 33, 7, a.line, a.line, null);
                if (i == 2)
                {
                    using (var pen = new Pen(C(a.fg), 1.4f))
                    using (var rr = Round(b.X + 10, 16, 19, 13, 2))
                    {
                        g.DrawPath(pen, rr);
                        if (a.layout != 2)
                            g.DrawLine(pen, b.X + 19, 16, b.X + 19, 29);
                    }

                    a.TextAt(g, a.layout == 2 ? "单窗" : "分屏", b.X + 35, 0, 54, 44, 14, a.fg);
                }
                else if (i == 3)
                    a.TextAt(g, "还原布局", b.X, 0, b.Width, 44, 14, a.fg, false, true);
                else
                    a.Symbol(g, i == 4 ? 0xE713 : 0xE921, b.X + 9, 8, 16, a.fg);
            }
        }
    }

    static Color C(string hex)
    {
        return ColorTranslator.FromHtml("#" + hex);
    }

    static GraphicsPath Round(float x, float y, float w, float h, float r)
    {
        var p = new GraphicsPath();
        float d = 2 * r;
        p.AddArc(x, y, d, d, 180, 90);
        p.AddArc(x + w - d, y, d, d, 270, 90);
        p.AddArc(x + w - d, y + h - d, d, d, 0, 90);
        p.AddArc(x, y + h - d, d, d, 90, 90);
        p.CloseFigure();
        return p;
    }

    static void Box(Graphics g, int x, int y, int w, int h, int rad, string a, string b, string border)
    {
        using (var path = Round(x, y, w, h, rad))
        using (var brush = new LinearGradientBrush(new Rectangle(x, y, w, h), C(a), C(b), 55f))
        {
            g.FillPath(brush, path);
            if (border != null)
                using (var pen = new Pen(C(border)))
                    g.DrawPath(pen, path);
        }
    }

    static void Logo(Graphics g, float x, float y, float size)
    {
        var s = g.Save();
        g.TranslateTransform(x, y);
        g.ScaleTransform(size / 100, size / 100);
        Box(g, 0, 0, 99, 99, 24, "173878", "081427", null);
        using (var b = new LinearGradientBrush(new Point(14, 16), new Point(75, 75), C("78DFFF"), C("164BFF")))
            g.FillPolygon(b, new Point[] { new Point(14, 45), new Point(46, 20), new Point(66, 34), new Point(66, 55), new Point(46, 42), new Point(14, 68) });
        using (var b = new LinearGradientBrush(new Point(90, 30), new Point(35, 80), C("25F8C0"), C("049BCA")))
            g.FillPolygon(b, new Point[] { new Point(34, 46), new Point(54, 59), new Point(86, 32), new Point(86, 55), new Point(54, 81), new Point(34, 68) });
        g.Restore(s);
    }

    static void MakeIcon()
    {
        using (var m = new MemoryStream())
        using (var bmp = new Bitmap(256, 256))
        {
            using (var g = Graphics.FromImage(bmp))
            {
                g.SmoothingMode = SmoothingMode.AntiAlias;
                Logo(g, 0, 0, 256);
            }

            bmp.Save(m, System.Drawing.Imaging.ImageFormat.Png);
            using (var w = new BinaryWriter(File.Create(Path.Combine(dir, "Hub.ico"))))
            {
                w.Write(new byte[] { 0, 0, 1, 0, 1, 0, 0, 0, 0, 0, 1, 0, 32, 0 });
                w.Write((int)m.Length);
                w.Write(22);
                w.Write(m.ToArray());
            }
        }
    }

    bool dark = true;
    int theme;
    bool keys = true;
    bool[] registered = new bool[3];
    bool exiting;
    string fg, mut, line, bg, button;
    float scale = 1;
    int hover = -1;
    NotifyIcon tray;
    ContextMenuStrip menu, settings;
    System.Windows.Forms.Timer tick = new System.Windows.Forms.Timer();
    void TextAt(Graphics g, string text, int x, int y, int w, int h, int px, string color, bool strong = false, bool mid = false, string face = "Microsoft YaHei UI")
    {
        using (var font = new Font(face, px, strong ? FontStyle.Bold : FontStyle.Regular, GraphicsUnit.Pixel))
        using (var ink = new SolidBrush(C(color)))
        using (var fmt = new StringFormat())
        {
            fmt.LineAlignment = StringAlignment.Center;
            fmt.Alignment = mid ? StringAlignment.Center : StringAlignment.Near;
            fmt.FormatFlags = StringFormatFlags.NoWrap;
            g.DrawString(text, font, ink, new RectangleF(x, y, w, h), fmt);
        }
    }

    void Symbol(Graphics g, int code, int x, int y, int size, string color)
    {
        TextAt(g, Char.ConvertFromUtf32(code), x, y, size + 12, size + 12, size, color, false, true, "Segoe MDL2 Assets");
    }

    Rectangle[] hits =
    {
        new Rectangle(22, 132, 303, 244),
        new Rectangle(355, 132, 303, 244),
        new Rectangle(22, 396, 303, 56),
        new Rectangle(355, 396, 303, 56),
        new Rectangle(489, 66, 119, 39),
        new Rectangle(616, 66, 42, 39),
        new Rectangle(587, 0, 46, 42),
        new Rectangle(633, 0, 47, 42),
        new Rectangle(14, 475, 335, 51)
    };
    void Draw(Graphics g)
    {
        g.SmoothingMode = SmoothingMode.AntiAlias;
        g.TextRenderingHint = System.Drawing.Text.TextRenderingHint.ClearTypeGridFit;
        g.Clear(C(bg));
        Box(g, 0, 0, 680, 43, 1, dark ? "1C2230" : "F5F9FF", bg, null);
        Logo(g, 18, 10, 24);
        TextAt(g, Title, 49, 0, 225, 43, 16, fg, true, false, "Segoe UI");
        if (hover == 7 || hover == 6)
            Box(g, hits[hover].X, 0, 46, 41, 2, hover == 7 ? "CE3344" : line, hover == 7 ? "CE3344" : line, null);
        Symbol(g, 0xE921, 595, 7, 15, fg);
        Symbol(g, 0xE8BB, 642, 7, 15, hover == 7 ? "FFFFFF" : fg);
        TextAt(g, "账号与布局", 21, 55, 270, 59, 28, fg, true);
        Box(g, 489, 66, 119, 39, 10, hover == 4 ? line : button, button, line);
        Symbol(g, dark ? 0xE706 : 0xE708, 496, 71, 17, fg);
        TextAt(g, dark ? "浅色模式" : "深色模式", 528, 66, 78, 39, 15, fg, true);
        Symbol(g, 0xE713, 620, 68, 22, hover == 5 ? "559DFF" : fg);
        for (int i = 0; i < 2; i++)
        {
            bool a = i == 0, live = Live(i);
            int x = a ? 22 : 355;
            string accent = a ? "2563F6" : "00877F", end = a ? "144AD6" : "006B68";
            Box(g, x, 132, 303, 244, 15, dark ? (a ? "182C4A" : "103638") : (a ? "EDF4FF" : "E3FBF6"), dark ? (a ? "101928" : "0E2023") : (a ? "F9FBFF" : "F6FFFD"), hover == i ? accent : (dark ? (a ? "35547B" : "22605F") : (a ? "BBCEFD" : "A5DFD5")));
            Box(g, x + 22, 155, 74, 74, 17, a ? "92CAFF" : "84F8DB", end, null);
            using (var clip = Round(x + 22, 155, 74, 74, 17))
            {
                var save = g.Save();
                g.SetClip(clip);
                using (var brush = new LinearGradientBrush(new Point(x + 43, 213), new Point(x + 98, 175), C(a ? "193BDE" : "008A77"), C(a ? "7856FF" : "04DAD4")))
                    g.FillPolygon(brush, new Point[] { new Point(x + 20, 204), new Point(x + 82, 150), new Point(x + 102, 155), new Point(x + 103, 180), new Point(x + 39, 233), new Point(x + 21, 231) });
                g.Restore(save);
            }

            TextAt(g, a ? "A" : "B", x + 22, 151, 74, 77, 46, "FFFFFF", true, true, "Segoe UI");
            string status = !valid ? "检测中" : live ? "运行中" : windows[i].background ? "后台中" : (DateTime.Now - last[i]).TotalSeconds < 15 ? "启动中" : "未启动";
            using (var brush = new SolidBrush(C(live ? "20C47A" : mut)))
                g.FillEllipse(brush, x + 217, 164, 9, 9);
            TextAt(g, status, x + 229, 152, 70, 32, 14, fg);
            TextAt(g, a ? "主账号" : "副账号", x + 19, 237, 270, 39, 24, fg, true);
            TextAt(g, a ? "Codex A" : "Codex B", x + 20, 275, 232, 27, 18, mut, false, false, "Segoe UI");
            Box(g, x + 20, 313, 263, 46, 10, hover == i ? (a ? "458AFF" : "00AAA2") : accent, end, a ? "437DFF" : "16AAA4");
            TextAt(g, live ? "进入标签页  ↗" : "打开账号  ↗", x + 20, 313, 263, 46, 17, "FFFFFF", true, true);
            Box(g, x, 396, 303, 56, 12, hover == i + 2 ? line : button, button, line);
            if (a)
                Symbol(g, 0xE945, x + 91, 409, 20, fg);
            else
                using (var pen = new Pen(C(fg), 1.8f))
                using (var rr = Round(x + 94, 416, 24, 16, 3))
                {
                    g.DrawPath(pen, rr);
                    g.DrawLine(pen, x + 106, 416, x + 106, 432);
                }

            TextAt(g, a ? "双开标签" : "左右分屏", x + 129, 396, 162, 56, 18, fg, true);
        }

        using (var pen = new Pen(C(line)))
            g.DrawLine(pen, 0, 474, 680, 474);
        string ok = shared ? (dark ? "4DD9A0" : "047856") : "EF9945";
        Symbol(g, 0xE71B, 16, 486, 17, ok);
        TextAt(g, shared ? "共享正常" : "共享差异", 47, 475, 91, 51, 14, ok, true);
        TextAt(g, count + " 个项目   ·   " + skills + " 个技能", 143, 475, 232, 51, 14, mut);
        ulong[] m = new ulong[8];
        m[0] = 64;
        if (GlobalMemoryStatusEx(m) && m[1] > 0)
        {
            double total = m[1] / 1073741824.0, used = total - m[2] / 1073741824.0;
            TextAt(g, String.Format("内存  {0:F1} / {1:F0} GB", used, total), 445, 475, 138, 51, 14, fg);
            Box(g, 578, 497, 78, 7, 3, line, line, null);
            string bar = used / total > .9 ? "FA984F" : "367EFF";
            Box(g, 578, 497, Math.Max(6, (int)(78 * used / total)), 7, 3, bar, bar, null);
        }

        if (note != "" && DateTime.Now < noteEnd)
        {
            Box(g, 14, 479, 652, 42, 8, button, button, line);
            TextAt(g, note, 18, 479, 644, 42, 14, fg, false, true);
        }

        using (var pen = new Pen(C(line)))
            g.DrawRectangle(pen, 0, 0, 679, 525);
    }

    protected override void OnResize(EventArgs e)
    {
        base.OnResize(e);
        if (WindowState == FormWindowState.Minimized && tray != null)
            Hide();
    }

    protected override void OnPaint(PaintEventArgs e)
    {
        e.Graphics.ScaleTransform(scale, scale);
        Draw(e.Graphics);
    }

    int Hit(MouseEventArgs e)
    {
        return Array.FindIndex(hits, r => r.Contains((int)(e.X / scale), (int)(e.Y / scale)));
    }

    protected override void OnMouseMove(MouseEventArgs e)
    {
        int i = Hit(e);
        if (hover != i)
        {
            hover = i;
            Cursor = i >= 0 ? Cursors.Hand : Cursors.Default;
            Invalidate();
        }
    }

    protected override void OnMouseLeave(EventArgs e)
    {
        hover = -1;
        Invalidate();
    }

    protected override void OnMouseDown(MouseEventArgs e)
    {
        if (e.Button == MouseButtons.Left && e.Y < 43 * scale && Hit(e) < 0)
        {
            ReleaseCapture();
            SendMessage(Handle, 0xA1, 2, 0);
        }
    }

    protected override void OnMouseClick(MouseEventArgs e)
    {
        if (e.Button != MouseButtons.Left)
            return;
        int i = Hit(e);
        if (i >= 0 && i < 4)
            Run(i);
        else if (i == 4)
            Change(dark ? 1 : 0);
        else if (i == 5)
            settings.Show(this, (int)(420 * scale), (int)(106 * scale));
        else if (i == 6)
            WindowState = FormWindowState.Minimized;
        else if (i == 7)
            Hide();
        else if (i == 8)
            Details();
    }

    void Details()
    {
        Check();
        Invalidate();
        MessageBox.Show(detail, "本地共享检查");
    }

    void Open()
    {
        if (layout != 0 && Live(active))
        {
            LayoutNow(active, layout == 2);
            return;
        }

        if (Live(0) || Live(1))
            LayoutNow(Live(0) ? 0 : 1, false);
        else
            ShowPanel();
    }

    void ExitHub()
    {
        exiting = true;
        RestoreAll(false);
        strip.Dispose();
        Close();
    }

    protected override void OnFormClosing(FormClosingEventArgs e)
    {
        if (!exiting && e.CloseReason == CloseReason.UserClosing)
        {
            e.Cancel = true;
            Hide();
        }

        base.OnFormClosing(e);
    }

    protected override void OnFormClosed(FormClosedEventArgs e)
    {
        tick.Stop();
        if (tray != null)
        {
            tray.Visible = false;
            tray.Dispose();
        }

        for (int i = 0; i < 3; i++)
            if (registered[i])
                UnregisterHotKey(Handle, 50 + i);
        base.OnFormClosed(e);
    }

    protected override void WndProc(ref Message m)
    {
        if (m.Msg == 0x800A)
        {
            Open();
            return;
        }

        if (m.Msg == 0x312)
        {
            int i = m.WParam.ToInt32() - 50;
            if (i == 2)
                Run(layout == 2 ? active : 3);
            else
                SelectTab(i);
            return;
        }

        base.WndProc(ref m);
    }

    void Hotkeys()
    {
        for (int i = 0; i < 3; i++)
        {
            if (registered[i])
                UnregisterHotKey(Handle, 50 + i);
            registered[i] = keys && RegisterHotKey(Handle, i + 50, 0x4003, (uint)(49 + i));
        }

        if (keys && registered.Contains(false))
            Info("部分 Ctrl + Alt 快捷键被占用，可使用托盘菜单切换");
    }

    class Palette : ProfessionalColorTable
    {
        Color back, over, edge;
        public Palette(Color b, Color o, Color e)
        {
            back = b;
            over = o;
            edge = e;
        }

        public override Color ToolStripDropDownBackground
        {
            get
            {
                return back;
            }
        }

        public override Color MenuItemSelected
        {
            get
            {
                return over;
            }
        }

        public override Color MenuItemBorder
        {
            get
            {
                return over;
            }
        }

        public override Color MenuBorder
        {
            get
            {
                return edge;
            }
        }

        public override Color SeparatorDark
        {
            get
            {
                return edge;
            }
        }

        public override Color SeparatorLight
        {
            get
            {
                return edge;
            }
        }
    }

    ContextMenuStrip CreateMenu()
    {
        var m = new ContextMenuStrip
        {
            ShowImageMargin = false,
            BackColor = C(button),
            ForeColor = C(fg),
            Font = Font,
            Renderer = new ToolStripProfessionalRenderer(new Palette(C(button), C(line), C(line)))
        };
        return m;
    }

    void Add(ContextMenuStrip m, string label, Action act)
    {
        var item = m.Items.Add(label, null, (s, e) => act());
        item.Padding = new Padding(9, 6, 10, 6);
    }

    void Menus()
    {
        if (menu != null)
        {
            menu.Dispose();
            settings.Dispose();
        }

        menu = CreateMenu();
        settings = CreateMenu();
        Add(menu, "打开标签工作台", Open);
        Add(menu, "账号与设置", ShowPanel);
        Add(menu, "还原布局", () => RestoreAll(true));
        Add(menu, "主账号" + (registered[0] ? "          Ctrl+Alt+1" : ""), () => Run(0));
        Add(menu, "副账号" + (registered[1] ? "          Ctrl+Alt+2" : ""), () => Run(1));
        Add(menu, "分屏 / 单窗" + (registered[2] ? "       Ctrl+Alt+3" : ""), () => Run(layout == 2 ? active : 3));
        Add(menu, "一键双开", () => Run(2));
        menu.Items.Add(new ToolStripSeparator());
        Add(menu, "退出管理器", ExitHub);
        for (int i = 0; i < 3; i++)
        {
            int k = i;
            Add(settings, (theme == k ? "✓  " : "    ") + new[] { "深色模式", "浅色模式", "跟随系统" }[i], () => BeginInvoke(new Action(() => Change(k))));
        }

        settings.Items.Add(new ToolStripSeparator());
        Add(settings, keys ? "关闭全局快捷键" : "启用全局快捷键", () => BeginInvoke(new Action(() =>
        {
            keys = !keys;
            Hotkeys();
            Change(theme);
        })));
        Add(settings, "检查项目与技能", Details);
        Add(settings, "打开使用说明", () => Process.Start("notepad.exe", "\"" + Path.Combine(dir, "使用说明.txt") + "\""));
        Add(settings, "退出管理器", ExitHub);
        if (tray != null)
            tray.ContextMenuStrip = menu;
    }

    bool SystemDark()
    {
        return Convert.ToInt32(Registry.GetValue(@"HKEY_CURRENT_USER\Software\Microsoft\Windows\CurrentVersion\Themes\Personalize", "AppsUseLightTheme", 1)) == 0;
    }

    void Change(int n)
    {
        theme = n;
        Apply();
        try
        {
            Directory.CreateDirectory(root);
            File.WriteAllLines(prefs, new[] { theme.ToString(), keys.ToString() });
        }
        catch
        {
            Info("当前设置无法保存");
        }
    }

    void Apply()
    {
        dark = theme == 0 || (theme == 2 && SystemDark());
        fg = dark ? "F3F6FC" : "192134";
        mut = dark ? "A8B6CB" : "52647B";
        bg = dark ? "101319" : "FCFDFF";
        button = dark ? "1C222B" : "F3F6FC";
        line = dark ? "354151" : "D3DCE9";
        BackColor = C(bg);
        Menus();
        Invalidate();
        if (strip != null)
            strip.Invalidate();
    }

    Hub(bool test)
    {
        Text = Title;
        DoubleBuffered = true;
        FormBorderStyle = FormBorderStyle.None;
        StartPosition = FormStartPosition.CenterScreen;
        Font = new Font("Microsoft YaHei UI", 10);
        AutoScaleMode = AutoScaleMode.None;
        using (var g = CreateGraphics())
            scale = Math.Min(g.DpiX / 96f, Math.Min((Screen.PrimaryScreen.WorkingArea.Height - 18) / 526f, (Screen.PrimaryScreen.WorkingArea.Width - 10) / 680f));
        ClientSize = new Size((int)(680 * scale), (int)(526 * scale));
        Icon = new Icon(Path.Combine(dir, "Hub.ico"));
        if (File.Exists(prefs))
        {
            var lines = File.ReadAllLines(prefs);
            if (lines.Length == 2)
            {
                int.TryParse(lines[0], out theme);
                keys = lines[1] != "False";
            }
        }

        strip = new TabBar(this);
        watch.Interval = 300;
        watch.Tick += (s, e) => Observe();
        Check();
        if (test)
        {
            Apply();
            return;
        }

        tray = new NotifyIcon
        {
            Icon = Icon,
            Text = Title,
            Visible = true
        };
        tray.MouseClick += (s, e) =>
        {
            if (e.Button == MouseButtons.Left)
                Open();
        };
        Hotkeys();
        Apply();
        autoOpen = true;
        int ticks = 0;
        tick.Interval = 1500;
        tick.Tick += (s, e) =>
        {
            ticks++;
            if (theme == 2 && SystemDark() != dark)
                Apply();
            if (Visible || pending >= 0 || ticks % 8 == 0 || (layout != 0 && ticks % 4 == 0 && (!Live(0) || !Live(1))))
                RefreshState();
            if (ticks % 40 == 0 && Visible)
                Check();
        };
        Shown += (s, e) =>
        {
            RefreshState();
            tick.Start();
        };
    }

    static void LayoutTest()
    {
        using (var app = new Hub(true))
        using (var one = new Form())
        using (var two = new Form())
        {
            one.Text = "Hub layout check A";
            two.Text = "Hub layout check B";
            var log = new List<string>();
            one.StartPosition = two.StartPosition = FormStartPosition.Manual;
            Rectangle r = Screen.PrimaryScreen.WorkingArea;
            one.Bounds = new Rectangle(r.Left + 40, r.Top + 60, 420, 370);
            two.Bounds = new Rectangle(r.Left + 120, r.Top + 130, 480, 395);
            one.Show();
            two.Show();
            Application.DoEvents();
            var a = one.Bounds;
            var b = two.Bounds;
            int pid = Process.GetCurrentProcess().Id;
            app.valid = true;
            app.windows = new[]
            {
                new Win
                {
                    pid = pid,
                    handle = one.Handle
                },
                new Win
                {
                    pid = pid,
                    handle = two.Handle
                }
            };
            app.LayoutNow(0, false);
            Application.DoEvents();
            log.Add("work=" + r + " scale=" + app.scale + " bar=" + app.strip.Bounds);
            log.Add("single=" + Frame(one.Handle) + " B=" + Frame(two.Handle));
            app.strip.Activate();
            Application.DoEvents();
            log.Add("bar active=" + (GetForegroundWindow() == app.strip.Handle));
            app.SelectTab(1);
            Application.DoEvents();
            for (int j = 0; j < 15 && GetForegroundWindow() != two.Handle; j++)
            {
                System.Threading.Thread.Sleep(15);
                Application.DoEvents();
            }

            log.Add("B active inside test app=" + (Form.ActiveForm == two));
            log.Add("select B=" + (app.active == 1) + " focused=" + (GetForegroundWindow() == two.Handle));
            foreach (int i in new[]
            {
                0,
                1
            }

            )
            {
                app.theme = i;
                app.Apply();
                using (var bmp = new Bitmap(app.strip.Width, app.strip.Height))
                {
                    using (var g = Graphics.FromImage(bmp))
                        app.strip.Render(g, app.scale);
                    bmp.Save(Path.Combine(dir, "tabs" + i + ".png"));
                }
            }

            app.SelectTab(0);
            Application.DoEvents();
            log.Add("back A=" + (app.active == 0) + " focused=" + (GetForegroundWindow() == one.Handle) + " A active inside test app=" + (Form.ActiveForm == one));
            app.LayoutNow(0, true);
            Application.DoEvents();
            log.Add("split=" + app.layout + " " + Frame(one.Handle) + " " + Frame(two.Handle));
            app.LayoutNow(1, false);
            Application.DoEvents();
            log.Add("return to B=" + (app.active == 1 && app.layout == 1));
            app.RestoreAll(false);
            Application.DoEvents();
            log.Add("restore=" + (one.Bounds == a && two.Bounds == b));
            app.strip.Dispose();
            File.WriteAllLines(Path.Combine(dir, "layout-test.txt"), log);
        }
    }

    [STAThread]
    static void Main(string[] args)
    {
        SetProcessDPIAware();
        Application.EnableVisualStyles();
        Application.SetCompatibleTextRenderingDefault(false);
        if (args.Contains("--icon"))
        {
            MakeIcon();
            return;
        }

        if (args.Contains("--smoke"))
        {
            using (var f = new Hub(false))
            {
                f.autoOpen = false;
                var delay = new System.Windows.Forms.Timer
                {
                    Interval = 4500
                };
                delay.Tick += (s, e) =>
                {
                    delay.Stop();
                    File.WriteAllText(Path.Combine(dir, "smoke.txt"), "Window=" + f.IsHandleCreated + " Menu=" + f.menu.Items.Count + " Hotkeys=" + String.Join(",", f.registered) + " Tray=" + f.tray.Visible + " A=" + f.Live(0) + " B=" + f.Live(1));
                    f.ExitHub();
                };
                f.Shown += (s, e) =>
                {
                    f.Hide();
                    delay.Start();
                };
                Application.Run(f);
            }

            return;
        }

        if (args.Contains("--layout-test"))
        {
            LayoutTest();
            return;
        }

        if (args.Contains("--test"))
        {
            using (var f = new Hub(true))
            {
                f.windows = Scan();
                f.valid = true;
                foreach (int i in new[]
                {
                    1,
                    0
                }

                )
                {
                    f.theme = i;
                    f.Apply();
                    using (var b = new Bitmap(680, 526))
                    {
                        using (var g = Graphics.FromImage(b))
                            f.Draw(g);
                        b.Save(Path.Combine(dir, "preview" + i + ".png"));
                    }
                }

                File.WriteAllText(Path.Combine(dir, "check.txt"), String.Format("A={0} B={1} projects={2} skills={3} shared={4}", f.windows[0].pid, f.windows[1].pid, f.count, f.skills, f.shared));
            }

            return;
        }

        bool first;
        using (var mutex = new System.Threading.Mutex(true, @"Local\CodexHub.Dual", out first))
        {
            if (!first)
            {
                PostMessage(FindWindow(null, Title), 0x800A, 0, 0);
                return;
            }

            var main = new Hub(false);
            Application.Run(main);
        }
    }
}
