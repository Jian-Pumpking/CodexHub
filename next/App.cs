using System;
using System.Linq;
using System.Windows;
using System.Windows.Media;
using System.Windows.Input;
using System.Windows.Threading;
using System.Windows.Controls;
using System.Windows.Media.Imaging;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Threading.Tasks;
using System.IO;
using Obj = System.Collections.Generic.Dictionary<string, object>;
using Path = System.IO.Path;
using Forms = System.Windows.Forms;

[assembly: System.Reflection.AssemblyVersion("2.0.3.0")]
[assembly: System.Reflection.AssemblyProduct("Codex Hub Next")]
namespace HubNext
{
    sealed partial class Shell : UI
    {
        public Window Win;
        public Session[] Sessions;
        public int Active;
        Session Current
        {
            get
            {
                return Sessions[Active];
            }
        }

        bool split, fold, testing, end;
        readonly string store;
        readonly string[] args;
        readonly Pane[] views = new Pane[2];
        readonly Button[] tabs = new Button[2];
        readonly TextBlock[] states = new TextBlock[2];
        readonly Border[] marks = new Border[2];
        readonly List<string> dirs = new List<string>();
        readonly Dictionary<string, string>[] drafts =
        {
            new Dictionary<string, string>(),
            new Dictionary<string, string>()
        };
        Grid work, root;
        StackPanel recent;
        ScrollViewer historyScroll;
        Button allProjects;
        TextBlock caption, ram, folderName;
        Button newChat, splitter, folderPick, more;
        TextBox filter;
        ColumnDefinition side;
        DispatcherTimer heartbeat;
        Forms.NotifyIcon tray;
        string prefs
        {
            get
            {
                return Path.Combine(store, "workspace.json");
            }
        }

        public Shell(string[] argv)
        {
            args = argv;
            testing = argv.Contains("--ui-test") || argv.Contains("--read-test");
            store = testing ? Path.Combine(AppDomain.CurrentDomain.BaseDirectory, "preview") : Path.Combine(Client.Local, "CodexHubNext");
            Directory.CreateDirectory(store);
            Win = new Window
            {
                Title = "Codex Hub Next",
                Width = 1180,
                Height = 790,
                MinWidth = 820,
                MinHeight = 540,
                WindowStartupLocation = WindowStartupLocation.CenterScreen,
                FontFamily = new FontFamily("Microsoft YaHei UI, Segoe UI"),
                FontSize = 13,
                UseLayoutRounding = true,
                SnapsToDevicePixels = true
            };
            var area = SystemParameters.WorkArea;
            Win.Width = Math.Min(area.Width, Win.Width);
            Win.Height = Math.Min(area.Height, Win.Height);
            using (var st = typeof(Shell).Assembly.GetManifestResourceStream("Hub.ico"))
            {
                var dec = new IconBitmapDecoder(st, BitmapCreateOptions.PreservePixelFormat, BitmapCacheOption.OnLoad);
                Win.Icon = dec.Frames.OrderByDescending(f => f.PixelWidth).First();
            }

            Sessions = new[]
            {
                new Session(0, Win.Dispatcher),
                new Session(1, Win.Dispatcher)
            };
            if (!testing)
                Read();
            foreach (var s in Sessions)
            {
                var x = s;
                x.Changed = () =>
                {
                    if (end)
                        return;
                    views[x.Index].Update();
                    UpdateTabs();
                    if (Active == x.Index)
                        SideState();
                };
                x.UpdatedList = () =>
                {
                    if (end)
                        return;
                    views[x.Index].Update();
                    if (x == Current)
                        Reload();
                };
                x.Completed = () =>
                {
                    // Only inactive conversations own cached drafts.
                    x.Unseen = Active != x.Index || !Win.IsActive;
                    if (x.Unseen && tray != null)
                        tray.ShowBalloonTip(2800, "Codex Hub Next", x.Label + " · 本轮任务已结束", Forms.ToolTipIcon.Info);
                    Save();
                };
                x.ConfirmIdentity = () => Sessions[1 - x.Index].Identity == "" || !string.Equals(Sessions[1 - x.Index].Identity, x.Identity, StringComparison.OrdinalIgnoreCase);
            }

            if (!testing)
            {
                using (var st = typeof(Shell).Assembly.GetManifestResourceStream("Hub.ico"))
                    tray = new Forms.NotifyIcon
                    {
                        Icon = new System.Drawing.Icon(st, 32, 32),
                        Text = "Codex Hub Next",
                        Visible = true
                    };
                tray.MouseClick += (a, e) =>
                {
                    if (e.Button == Forms.MouseButtons.Left)
                        Show();
                };
                var menu = new Forms.ContextMenuStrip();
                menu.Items.Add("打开工作台", null, (a, e) => Show());
                menu.Items.Add("退出新版工作台", null, (a, e) =>
                {
                    Show();
                    Win.Close();
                });
                tray.ContextMenuStrip = menu;
            }

            Build();
            Win.PreviewKeyDown += Shortcut;
            Win.SizeChanged += (a, e) => Arrange();
            Win.Activated += (a, e) =>
            {
                Current.Unseen = false;
                UpdateTabs();
            };
            Win.Deactivated += (o, e) =>
            {
                if (dismiss != null && !showingDialog)
                    dismiss();
            };
            Win.SizeChanged += (o, e) =>
            {
                if (dismiss != null && !showingDialog)
                    dismiss();
            };
            Win.Closing += (o, e) =>
            {
                if (dismiss != null)
                {
                    e.Cancel = showingDialog;
                    dismiss();
                    if (e.Cancel)
                        return;
                }

                if (!testing && Sessions.Any(x => x.Running))
                {
                    Win.Hide();
                    tray.ShowBalloonTip(3500, "任务仍在运行", "工作台已收进托盘。要完全退出，先停止任务。", Forms.ToolTipIcon.Info);
                    e.Cancel = true;
                    return;
                }

                if (!testing && (Sessions.Any(x => !string.IsNullOrWhiteSpace(x.Draft)) || drafts.Any(t => t.Values.Any(v => !string.IsNullOrWhiteSpace(v)))) && !Ask("有尚未发送的草稿。退出会清除这些草稿，确定退出？", "退出工作台", "退出并清除", Active))
                {
                    e.Cancel = true;
                    return;
                }

                end = true;
                Save();
                heartbeat.Stop();
                foreach (var s in Sessions)
                    s.Close();
                if (tray != null)
                {
                    tray.Visible = false;
                    tray.Dispose();
                }
            };
            heartbeat = new DispatcherTimer
            {
                Interval = TimeSpan.FromSeconds(6)
            };
            heartbeat.Tick += (a, e) => Pulse();
            heartbeat.Start();
            Win.ContentRendered += Start;
        }

        async void Start(object o, EventArgs e)
        {
            Win.ContentRendered -= Start;
            if (testing)
            {
                if (args.Contains("--read-test"))
                    await ReadTest();
                else
                    await UiTest();
                return;
            }

            var active = Current;
            var other = Sessions[1 - Active];
            if (!split)
            {
                other.Asleep = true;
                other.Status = "点击连接";
                UpdateTabs();
            }

            await active.Connect();
            if (!end && split && !other.Ready && !other.Busy)
                await other.Connect();
            if (!end)
            {
                Reload();
                UpdateTabs();
                Save();
            }
        }

        public void Show()
        {
            Win.Show();
            if (Win.WindowState == WindowState.Minimized)
                Win.WindowState = WindowState.Normal;
            Win.Activate();
        }

        public bool Ask(string message, string title = "重连当前账号", string action = "重新连接", int index = -1)
        {
            return Dialog(title, message, action, "取消", index < 0 ? Active : index, true);
        }

        void Read()
        {
            try
            {
                if (!File.Exists(prefs))
                    return;
                var data = Json.Codec().Deserialize<Obj>(File.ReadAllText(prefs));
                Light = data.S("theme") == "light";
                Active = data.S("active") == "1" ? 1 : 0;
                split = data.S("split") == "True";
                fold = data.S("fold") == "True";
                foreach (var dir in data.Items("folders"))
                    if (Directory.Exists(dir.S("path")))
                        dirs.Add(dir.S("path"));
                foreach (var x in Sessions)
                {
                    var p = data.At(x.Badge);
                    foreach (var item in p.Items("manualFolders"))
                        if (Directory.Exists(item.S("path")))
                            x.ManualDirs.Add(item.S("path"));
                    x.ScopeName = p.S("scopeName");
                    var dir = p.S("dir");
                    if (Directory.Exists(dir))
                        x.Folder = dir;
                    x.ThreadId = p.S("id");
                    string selected = p.S("scope");
                    if (Directory.Exists(selected))
                        x.Scope = selected;
                    // Migrate the old automatically-narrowed scope without removing any saved chat.
                    if (p.At("scope") == null && Session.TestFolder(dir))
                    {
                        x.Folder = "";
                        x.ThreadId = "";
                    }

                    if (x.ThreadId == "" && x.Scope == "" && p.At("scope") == null && x.Folder != "")
                        x.Scope = x.Folder;
                    x.Model = p.S("model");
                    if (x.ThreadId != "")
                        x.Title = "上次会话";
                    foreach (var id in p.Items("owned"))
                        x.Owned.Add(id.S("id"));
                }
            }
            catch
            {
                foreach (var s in Sessions)
                    s.Fault = "未能还原工作台设置，已使用默认布局。";
            }
        }

        object Pref(Session s)
        {
            return new
            {
                dir = s.Folder,
                scope = s.Scope,
                scopeName = s.ScopeName,
                manualFolders = s.ManualDirs.Take(30).Select(path => new { path }).ToArray(),
                id = s.ThreadId,
                model = s.Model,
                owned = s.Owned.Select(t => new { id = t }).ToArray()
            };
        }

        void Save()
        {
            if (testing)
                return;
            try
            {
                var data = new
                {
                    theme = Light ? "light" : "dark",
                    active = Active,
                    split,
                    fold,
                    folders = dirs.Take(30).Select(t => new { path = t }).ToArray(),
                    A = Pref(Sessions[0]),
                    B = Pref(Sessions[1])
                };
                var tmp = prefs + ".new";
                File.WriteAllText(tmp, Json.Codec().Serialize(data));
                if (File.Exists(prefs))
                    File.Replace(tmp, prefs, null);
                else
                    File.Move(tmp, prefs);
            }
            catch
            {
                if (ram != null)
                    ram.Text = "布局未保存";
            }
        }

        void Build()
        {
            foreach (var p in views)
                if (p != null)
                    p.Detach();
            SetThemeResources();
            Win.Background = B(Bg);
            Win.Foreground = B(Ink);
            root = GridOf("244,*", "58,*");
            side = root.ColumnDefinitions[0];
            Win.Content = root;
            var left = GridOf("*", "58,54,42,43,40,*,48");
            left.Background = B(Side);
            var shell = Put(root, Box(left, Side, 0, Edge));
            shell.BorderThickness = new Thickness(0, 0, 1, 0);
            Grid.SetRowSpan(shell, 2);
            var logo = Put(left, Row());
            logo.Margin = M(18);
            Put(logo, new Image { Source = Win.Icon, Width = 29, Height = 29 });
            Put(logo, Txt("Codex Hub", 17, Ink, true)).Margin = M(9);
            Put(logo, Box(Txt("NEXT", 10, Accent(0), true), Tint(0), 5, null, 6, 3));
            newChat = Put(left, ActionBtn("\uE710", "新会话", NewChat, Raised, Ink, 38, "Ctrl + N"), 1);
            newChat.Margin = M(14, 4);
            var pr = GridOf("Auto,*,Auto", "*");
            Put(pr, FolderIcon(16, Soft));
            folderName = Put(pr, Txt("全部项目", 13, Ink, true), 0, 1);
            folderName.Margin = M(8);
            Put(pr, Glyph("\uE70D", 11, Soft), 0, 2);
            folderPick = Put(left, Btn(pr, ChooseFolder, null, 36), 2);
            folderPick.Margin = M(9);
            folderPick.HorizontalContentAlignment = HorizontalAlignment.Stretch;
            var f = GridOf("Auto,*", "*");
            Put(f, Glyph("\uE721", 14, Soft));
            var field = Put(f, new Grid(), 0, 1);
            field.Margin = M(8);
            var help = Put(field, Txt("筛选会话", 12, Soft));
            help.IsHitTestVisible = false;
            filter = Put(field, Plain("", 12));
            filter.TextWrapping = TextWrapping.NoWrap;
            filter.IsReadOnly = false;
            filter.VerticalContentAlignment = VerticalAlignment.Center;
            filter.TextChanged += (s, e) =>
            {
                help.Visibility = Vis(filter.Text.Length == 0);
                Reload();
            };
            Put(left, Box(f, Card, 7, Edge, 10, 2), 3).Margin = M(14, 5);
            var h = Put(left, GridOf("*,Auto,Auto", "*"), 4);
            h.Margin = new Thickness(19, 1, 10, 0);
            caption = Put(h, Txt("", 12, Soft, true));
            allProjects = Put(h, Btn(Txt("全部项目", 11.5, Accent(Active), true), () => ChangeFolder(Current, ""), null, 28, 5, "清除项目筛选"), 0, 1);
            Put(h, ActionBtn("\uE72C", "", Refresh, null, Soft, 29, "刷新历史与额度"), 0, 2);
            recent = new StackPanel
            {
                Margin = M(10, 2)
            };
            historyScroll = Put(left, new ScrollViewer { Content = recent, VerticalScrollBarVisibility = ScrollBarVisibility.Auto, HorizontalScrollBarVisibility = ScrollBarVisibility.Disabled }, 5);
            var bottom = GridOf("*,Auto", "*");
            ram = Put(bottom, Txt("", 11.5, Soft));
            Put(bottom, ActionBtn("\uE897", "帮助", Help, null, Soft, 29), 0, 1);
            Put(left, Box(bottom, Side, 0, Edge, 15, 0), 6).BorderThickness = new Thickness(0, 1, 0, 0);
            var hdr = GridOf("Auto,*,*,Auto", "*");
            hdr.Margin = M(9);
            Put(hdr, ActionBtn("\uE700", "", () =>
            {
                fold = !fold;
                Arrange();
                Save();
            }, null, Soft, 34, "收起或展开侧栏"));
            for (int i = 0; i < 2; i++)
            {
                int n = i;
                var rg = GridOf("Auto,*,Auto", "*");
                Put(rg, Box(Txt(Sessions[i].Badge, 12, "White", true), Solid(i), 6, null, 7, 3)).VerticalAlignment = VerticalAlignment.Center;
                Put(rg, Txt(Sessions[i].Label, 13, Ink, true), 0, 1).Margin = M(8);
                states[i] = Put(rg, Txt("", 11, Soft), 0, 2);
                var b = tabs[i] = Btn(rg, () => Activate(n, true), null, 39, 10, "Ctrl + " + (i + 1));
                b.HorizontalContentAlignment = HorizontalAlignment.Stretch;
                var mark = marks[i] = Put(hdr, Box(b, Side, 0), 0, 1 + i);
                mark.BorderThickness = new Thickness(0, 0, 0, 2);
                mark.Margin = M(4, 7);
                mark.MaxWidth = 320;
            }

            var right = Put(hdr, Row(), 0, 3);
            splitter = Put(right, ActionBtn("\uE89F", split ? "单窗" : "并排", Toggle, null, Ink, 32, "Ctrl + 3"));
            Put(right, ActionBtn(Light ? "\uE708" : "\uE706", "", () =>
            {
                Light = !Light;
                Build();
                Save();
            }, null, Soft, 32, "切换明暗主题"));
            Put(root, Box(hdr, Side, 0, Edge), 0, 1).BorderThickness = new Thickness(0, 0, 0, 1);
            work = Put(root, GridOf("*,1,*", "*"), 1, 1);
            Put(work, new Border { Background = B(Edge) }, 0, 1);
            foreach (var x in Sessions)
            {
                var view = views[x.Index] = new Pane(this, x);
                Put(work, view.Root, 0, x.Index * 2);
            }

            Arrange();
            Reload();
            UpdateTabs();
            Pulse();
        }

        void Arrange()
        {
            if (root == null)
                return;
            double width = Win.ActualWidth > 0 ? Win.ActualWidth : Win.Width;
            side.Width = new GridLength(fold ? 0 : split && width < 1150 ? 200 : 244);
            root.Children[0].Visibility = Vis(side.Width.Value > 0);
            work.ColumnDefinitions[1].Width = new GridLength(split ? 1 : 0);
            for (int i = 0; i < 2; i++)
            {
                bool visible = split || i == Active;
                work.ColumnDefinitions[i * 2].Width = new GridLength(visible ? 1 : 0, GridUnitType.Star);
                views[i].Root.Visibility = Vis(visible);
            }
        }

        public async void Activate(int index, bool focus)
        {
            bool change = Active != index;
            Active = index;
            var x = Current;
            x.Unseen = false;
            x.Touch();
            if (change)
            {
                filter.Clear();
                Arrange();
                Reload();
                foreach (var p in views)
                    p.Update();
                Save();
            }

            UpdateTabs();
            if (focus)
                views[index].Edit.Focus();
            if (x.Asleep)
                await x.Connect();
        }

        void Toggle()
        {
            split = !split;
            if (split && Win.ActualWidth < 1090)
                fold = true;
            Build();
            Save();
            if (split)
                foreach (var x in Sessions)
                    if (x.Asleep)
                        Reconnect(x);
        }

        void UpdateTabs()
        {
            foreach (var x in Sessions)
            {
                int i = x.Index;
                var sel = Active == i;
                tabs[i].Background = B(sel ? Tint(i) : Side);
                marks[i].BorderBrush = B(sel ? Accent(i) : Side);
                states[i].Text = x.Approvals.Count > 0 ? "● 待确认" : x.Running ? "● 运行中" : x.Reading ? "读取中" : x.Unseen ? "● 已完成" : x.Fault != "" ? "需查看" : x.Status;
                states[i].Foreground = B(x.Fault != "" || x.Approvals.Count > 0 ? Warn : x.Running || x.Unseen || sel ? Accent(i) : Soft);
                string id = x.Identity;
                int at = id.IndexOf('@');
                tabs[i].ToolTip = x.Label + "   Ctrl + " + (i + 1) + (at > 0 ? "\n" + id.Substring(0, 1) + "•••" + id.Substring(at) : "") + "\n" + x.Status;
            }
        }

        void SideState()
        {
            var x = Current;
            newChat.IsEnabled = !x.Busy;
            folderPick.IsEnabled = !x.Busy;
            folderName.Text = x.Scope == "" ? "全部项目" : x.Display(x.Scope);
            folderPick.ToolTip = x.Scope == "" ? "切换项目" : x.Scope;
            allProjects.Visibility = Vis(x.Scope != "");
            allProjects.IsEnabled = !x.Busy;
            caption.Text = x.Scope == "" ? x.Label + "  /  最近会话" : "项目会话";
            recent.IsEnabled = x.Ready && !x.Busy;
        }

        void Reload()
        {
            SideState();
            recent.Children.Clear();
            var x = Current;
            string q = filter.Text.Trim();
            foreach (var entry in x.History)
            {
                var e = entry;
                if (x.Scope != "" && !Client.SameDir(x.Scope, e.Dir))
                    continue;
                if (q == "" && x.Scope == "" && x.ThreadId != e.Id && IsConnectionTest(e))
                    continue;
                if (q != "" && (e.Name + " " + e.Dir + " " + x.Display(e.Dir) + " " + string.Join(" ", x.Labels(e.Dir))).IndexOf(q, StringComparison.CurrentCultureIgnoreCase) < 0)
                    continue;
                var texts = new StackPanel
                {
                    VerticalAlignment = VerticalAlignment.Center
                };
                Put(texts, Txt(e.Name, 12.5, e.Id == x.ThreadId ? Accent(Active) : Ink, e.Id == x.ThreadId));
                Put(texts, Txt(x.Display(e.Dir), 11, Soft)).Margin = new Thickness(0, 3, 0, 0);
                var b = Put(recent, Btn(texts, () => Select(x, e), x.ThreadId == e.Id ? Tint(Active) : null, 53, 10, e.Name + "\n" + e.Dir));
                b.HorizontalContentAlignment = HorizontalAlignment.Stretch;
            }

            if (recent.Children.Count == 0)
                Put(recent, Txt(x.Connecting ? "正在加载…" : !x.Ready ? "等待账号连接" : q != "" ? "没有匹配的会话" : x.Scope != "" ? "此项目还没有会话" : "暂无最近会话", 12, Soft)).Margin = M(10, 20);
            if (x.More)
                more = Put(recent, ActionBtn("", "加载更多", async () =>
                {
                    more.IsEnabled = false;
                    await x.ListRecent(true);
                }, null, Accent(Active)));
        }

        string DraftKey(Session x)
        {
            return x.ThreadId + "|" + x.Folder;
        }

        void SaveDraft(Session x)
        {
            if (x.Draft.Length == 0)
                drafts[x.Index].Remove(DraftKey(x));
            else
                drafts[x.Index][DraftKey(x)] = x.Draft;
        }

        void GetDraft(Session x)
        {
            string draft;
            if (drafts[x.Index].TryGetValue(DraftKey(x), out draft))
            {
                x.Draft = draft;
                drafts[x.Index].Remove(DraftKey(x));
            }

            views[x.Index].Restore();
        }

        async void Select(Session x, Entry e)
        {
            if (x.Busy || x.ThreadId == e.Id)
                return;
            SaveDraft(x);
            await x.Load(e);
            // A failed read leaves the original editor active.
            if (x.ThreadId != e.Id)
                drafts[x.Index].Remove(DraftKey(x));
            if (x.ThreadId == e.Id)
            {
                x.Writable = false;
                GetDraft(x);
                views[x.Index].Update();
                Save();
            }

            if (Current == x)
                Reload();
        }

        public void Back(Session x)
        {
            if (x.Busy)
                return;
            if (Current != x)
                Activate(x.Index, false);
            if (x.ThreadId == "")
            {
                if (x.Scope != "")
                    ChangeFolder(x, "");
                return;
            }

            var offset = historyScroll.VerticalOffset;
            SaveDraft(x);
            x.Fresh(x.Scope);
            GetDraft(x);
            if (fold)
            {
                fold = false;
                Arrange();
            }

            Reload();
            historyScroll.ScrollToVerticalOffset(offset);
            views[x.Index].Update();
            Save();
        }

        void NewChat()
        {
            var x = Current;
            if (x.Busy)
                return;
            SaveDraft(x);
            x.Fresh(x.Folder);
            x.Writable = false;
            GetDraft(x);
            views[Active].Update();
            if (x.Folder == "")
                Folder(x);
            else
            {
                Refresh();
                views[Active].Edit.Focus();
            }

            Save();
        }

        static bool IsConnectionTest(Entry e)
        {
            return Session.TestFolder(e.Dir) && e.Name == "请只回复 OK，不使用工具。";
        }

        void ChooseFolder()
        {
            var x = Current;
            var menu = new List<Choice>();
            menu.Add(new Choice("全部项目", "", "\uE80A", x.Scope == "", () =>
            {
                if (x.Scope != "")
                    ChangeFolder(x, "");
                else if (x.ThreadId != "")
                    Back(x);
            }));
            var seen = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
            foreach (var row in x.Names)
            {
                seen.Add(row.Key);
                menu.Add(FolderChoice(x, row.Key, row.Value, false));
            }
            foreach (var path in x.ManualDirs.Select(Session.Normal))
                if (path != "" && seen.Add(path))
                    menu.Add(FolderChoice(x, path, x.Display(path), false));
            // Legacy shared recents are not evidence that a folder was manually added.
            var paths = new[] { x.Scope, x.Folder }.Concat(x.KnownDirs).Concat(x.History.Select(e => e.Dir)).Concat(dirs);
            foreach (var path in paths.Select(Session.Normal))
                if (path != "" && seen.Add(path))
                    menu.Add(FolderChoice(x, path, x.Display(path), true));

            Options(folderPick, "切换项目", menu, x.Index, true);
        }

        Choice FolderChoice(Session x, string path, string name, bool historical)
        {
            bool current = Client.SameDir(x.Scope, path) && name == x.Display(path);
            return new Choice(name, path, "folder", current, () =>
            {
                if (!current)
                    ChangeFolder(x, path, name);
                else if (x.ThreadId != "")
                    Back(x);
            }) { Historical = historical };
        }

        public void Folder(Session x)
        {
            if (x.Busy)
                return;
            using (var f = new Forms.FolderBrowserDialog
            {
                Description = "选择 " + x.Label + " 的工作文件夹",
                ShowNewFolderButton = true,
                SelectedPath = x.Folder
            }

            )
            {
                if (f.ShowDialog() != Forms.DialogResult.OK)
                    return;
                x.ManualDirs.RemoveAll(p => Client.SameDir(p, f.SelectedPath));
                x.ManualDirs.Insert(0, f.SelectedPath);
                ChangeFolder(x, f.SelectedPath);
            }
        }

        async void ChangeFolder(Session x, string folder, string name = "")
        {
            if (x.Busy)
                return;
            if (folder != "" && !Directory.Exists(folder))
            {
                x.Fail("找不到这个文件夹。");
                return;
            }

            string transfer = x.ThreadId == "" && x.Folder == "" ? x.Draft : "";
            if (transfer == "")
                SaveDraft(x);
            x.ScopeName = name;
            x.Scope = folder;
            x.Fresh(folder);
            x.Writable = false;
            if (transfer != "" && folder != "")
            {
                x.Draft = transfer;
                views[x.Index].Restore();
            }
            else
                GetDraft(x);
            x.History.Clear();
            filter.Clear();
            Reload();
            views[x.Index].Update();
            Save();
            await x.ListRecent();
        }

        async void Refresh()
        {
            var x = Current;
            if (x.Busy)
                return;
            if (x.Ready)
            {
                await x.ListRecent();
                await x.RefreshQuota();
            }
            else
                await x.Connect();
        }

        public async void Reconnect(Session x)
        {
            if (x.Connecting || x.Reading)
                return;
            if (x.Running && !Ask("重连将中断" + x.Label + "当前任务，未保存的结果可能丢失。只重启此标签的连接吗？"))
                return;
            x.Close();
            await x.Connect();
        }

        void Shortcut(object o, KeyEventArgs e)
        {
            if (flyout != null)
            {
                LayerKey(e);
                return;
            }

            if (Keyboard.Modifiers == ModifierKeys.Alt && (e.Key == Key.Left || (e.Key == Key.System && e.SystemKey == Key.Left)))
            {
                e.Handled = true;
                Back(Current);
                return;
            }

            if (Keyboard.Modifiers != ModifierKeys.Control)
                return;
            switch (e.Key)
            {
                case Key.D1:
                    Activate(0, true);
                    break;
                case Key.D2:
                    Activate(1, true);
                    break;
                case Key.Tab:
                    Activate(1 - Active, true);
                    break;
                case Key.D3:
                    Toggle();
                    break;
                case Key.N:
                    NewChat();
                    break;
                case Key.O:
                    Folder(Current);
                    break;
                case Key.K:
                    if (side.Width.Value > 0)
                        filter.Focus();
                    break;
                default:
                    return;
            }

            e.Handled = true;
        }

        [DllImport("kernel32.dll")]
        static extern bool GlobalMemoryStatusEx([In, Out] ulong[] data);
        void Pulse()
        {
            ulong[] m = new ulong[8];
            m[0] = 64;
            if (GlobalMemoryStatusEx(m))
            {
                double avail = m[2] / 1073741824.0;
                ram.Text = (avail < 0.7 ? "内存紧张  " : "可用内存  ") + avail.ToString("F1") + " GB";
                ram.Foreground = B(avail < 0.7 ? Warn : Soft);
                ram.ToolTip = "整机可用物理内存 · 闲置后台连接会自动休眠";
            }

            if (!testing)
                foreach (var x in Sessions)
                    if (x.Ready && !x.Busy && !split && Active != x.Index && x.Approvals.Count == 0 && DateTime.Now - x.LastUse > TimeSpan.FromMinutes(m[2] > 0 && m[2] < 800UL * 1024 * 1024 ? 2 : 20))
                        x.Close(true);
        }

        public void Approve(Session s, Obj req)
        {
            if (!s.Approvals.Contains(req))
                return;
            var p = req.At("params");
            bool command = req.S("method").Contains("commandExecution");
            var content = "账号    " + s.Label + "\n项目    " + s.Folder + "\n\n" + (command ? "命令\n" + p.S("command") + "\n目录\n" + p.S("cwd") : "申请修改文件\n" + p.S("grantRoot")) + "\n\n" + p.S("reason");
            if (p.At("networkApprovalContext") != null)
                content += "\n网络请求\n" + Json.Codec().Serialize(p.At("networkApprovalContext"));
            if (p.At("additionalPermissions") != null)
                content += "\n权限\n" + Json.Codec().Serialize(p.At("additionalPermissions"));
            bool allow = Details("确认这一次操作", content, true);
            s.Decide(req, allow);
        }

        public void Review(Session s)
        {
            Details(s.Label + " · 最近一轮改动", s.Diff, false);
        }

        bool Details(string title, string text, bool ask)
        {
            return Dialog(title, text, ask ? "仅允许本次" : "", ask ? "拒绝" : "关闭", Active, false);
        }

        void Help()
        {
            Details("Codex Hub Next  ·  2.0.3 预览版", "快捷键（仅本窗口内）\nCtrl + 1 / 2     主账号 / 副账号\nCtrl + Tab       切换账号\nCtrl + 3         并排 / 单窗\nAlt + ←          返回会话列表或全部项目\nCtrl + N         新会话\nCtrl + O         选择目录\n项目菜单可输入名称或路径，按 ↑ ↓ 选择，Enter 确认，Esc 关闭。\nCtrl + K         筛选已加载会话\nEnter            发送    Shift + Enter 换行\n\n" + "项目与历史\n点开历史不会改变项目筛选，点击左上角的返回可回到列表。通过侧栏主动切换项目，点“全部项目”即可清除筛选。首次向其他客户端创建的会话发送时，新版会创建副本。选择“项目可写”允许 Codex 直接修改所选项目，两个账号同时改写同一路径时会提示。\n\n" + "运行与恢复\n任务在切换标签后继续。运行时关闭窗口会收进托盘，点击托盘图标可恢复。没有运行任务时关闭会退出。隐藏且空闲的账号连接 20 分钟后休眠（整机可用内存低于 800 MB 时为 2 分钟），点击标签唤醒。重连只影响本标签。草稿仅在内存中保留。\n\n" + "工作台通过 Codex app-server 读取两个账号的本地会话和额度，额度可能延迟。登录或重新认证请使用原版。此独立预览版没有接管原版桌面客户端。", false);
        }

        async Task ReadTest()
        {
            var report = new List<string>();
            try
            {
                foreach (var s in Sessions)
                {
                    Activate(s.Index, false);
                    await s.Connect();
                    if (!s.Ready || s.History.Count == 0)
                        throw new Exception("No history or login: " + s.Badge + " Ready=" +s.Ready+" projects="+s.Names.Count+" fault="+Json.Short(s.Fault,160));
                    var e = s.History.FirstOrDefault(h => h.Dir.EndsWith(@"HubNext-lab\empty", StringComparison.OrdinalIgnoreCase));
                    if (e == null)
                        e = s.History[0];
                    await s.Load(e);
                    await Task.Delay(200);
                    report.Add(s.Badge + " history=" + s.History.Count + " models=" + s.Models.Count + " loaded=" + (s.ThreadId == e.Id) + " renderedMessages=" + s.Lines.Count + " verifiedOK=" + s.Lines.Any(l => l.Kind == "agent" && l.Text.Trim() == "OK"));
                    if (s.ThreadId != e.Id || !string.IsNullOrEmpty(s.Fault))
                        throw new Exception("Thread read failed");
                    Reload();
                    if (s.Scope != "" || folderName.Text != "全部项目" || recent.Children.Count < s.History.Count(h => h.Id == s.ThreadId || !IsConnectionTest(h)) || !views[s.Index].BackButton.IsVisible)
                        throw new Exception("Unintended filter");
                    ChooseFolder();
                    int projects = menuRows.Count - 1;
                    dismiss();
                    report.Add(s.Badge + " registered=" + s.Names.Count + " folderChoices=" + projects);
                    if (projects < 2)
                        throw new Exception("Project list incomplete");
                    Back(s);
                    if (s.ThreadId != "" || s.Folder != "" || s.Scope != "")
                        throw new Exception("Back failed");
                    var folder = e.Dir;
                    s.Scope = folder;
                    s.Fresh(folder);
                    await s.ListRecent();
                    ChooseFolder();
                    if (menuRows.Count - 1 < projects)
                        throw new Exception("Lost projects after filtering");
                    dismiss();
                    await s.Load(e);
                    Back(s);
                    if (s.Scope != folder || s.Folder != folder || s.ThreadId != "")
                        throw new Exception("Filtered back failed");
                    s.Scope = "";
                    s.Fresh("");
                    await s.ListRecent();
                    report.Add(s.Badge + " cleared filter, restored=" + s.History.Count);
                }

                Toggle();
                await Task.Delay(300);
                if (!views.All(v => v.Root.IsVisible) || Sessions[0].Identity == Sessions[1].Identity)
                    throw new Exception("Split identity mismatch");
                report.Add("Split two different accounts OK");
                Sessions[1].Close(true);
                Activate(1, true);
                for (int k = 0; k < 180 && !Sessions[1].Ready; k++)
                    await Task.Delay(125);
                report.Add("Wake=" + Sessions[1].Ready + " first still connected=" + Sessions[0].Ready);
                if (!Sessions.All(s => s.Ready))
                    throw new Exception("Wake test failed");
            }
            catch (Exception e)
            {
                report.Add(e.GetType().Name + " " + e.Message);
                Environment.ExitCode = 1;
            }
            finally
            {
                File.WriteAllLines(Path.Combine(store, "read.txt"), report);
                Win.Close();
            }
        }

        async Task UiTest()
        {
            try
            {
                await Task.Delay(300);
                foreach (var s in Sessions)
                {
                    s.Status = "就绪";
                    s.Ready = true;
                    s.Folder = @"D:\Demo\Codex Hub Next";
                    s.History.Add(new Entry { Name = "设计双账号工作台", Dir = s.Folder, Id = "demo1" });
                    s.History.Add(new Entry { Name = "核对安装包与预览图", Dir = s.Folder, Id = "demo2" });
                    s.History.Add(new Entry { Name = "测试标签与分屏布局", Dir = s.Folder, Id = "demo3" });
                    s.Changed();
                }

                Reload();
                Snapshot("dark");
                var demo = Sessions[0];
                var test = new Entry { Name = "请只回复 OK，不使用工具。", Dir = @"D:\Demo\HubNext-lab\empty", Id = "demo-test" };
                demo.History.Add(test);
                Reload();
                if (recent.Children.Count != 3)
                    throw new Exception("Connection test clutter");
                filter.Text = "连接测试";
                if (recent.Children.Count != 1 || !(recent.Children[0] is Button))
                    throw new Exception("Test no longer searchable");
                filter.Clear();
                demo.History.Remove(test);
                demo.ThreadId = "demo1";
                demo.Title = "设计双账号工作台";
                demo.Lines.Add(new Line("user", "怎么返回会话列表？"));
                demo.Lines.Add(new Line("agent", "点击左上角的「返回」，或按 Alt + ←。"));
                demo.History.Add(new Entry { Name = "整理本周计划", Dir = @"D:\Demo\Projects\项目周报", Id = "demo4" });
                demo.Reset();
                demo.Changed();
                Reload();
                root.UpdateLayout();
                if (recent.Children.Count != 4 || folderName.Text != "全部项目" || !views[0].BackButton.IsVisible)
                    throw new Exception("Thread opened with incorrect sidebar scope");
                Snapshot("return");
                views[0].Edit.Text = "会话草稿";
                views[0].BackButton.RaiseEvent(new RoutedEventArgs(Button.ClickEvent));
                if (demo.ThreadId != "" || demo.Folder != "" || drafts[0][@"demo1|D:\Demo\Codex Hub Next"] != "会话草稿" || recent.Children.Count != 4)
                    throw new Exception("Back to all and keep draft");
                demo.Scope = demo.Folder = @"D:\Demo\Codex Hub Next";
                views[0].Edit.Text = "项目新会话草稿";
                SaveDraft(demo);
                demo.ThreadId = "demo1";
                GetDraft(demo);
                if (views[0].Edit.Text != "会话草稿")
                    throw new Exception("History draft not restored");
                demo.Draft = "";
                views[0].Restore();
                demo.Completed();
                Back(demo);
                if (views[0].Edit.Text != "项目新会话草稿" || drafts[0].ContainsKey(DraftKey(demo)))
                    throw new Exception("Completed history turn lost the new chat draft");
                if (demo.Folder != demo.Scope || recent.Children.Count != 3 || allProjects.Visibility != Visibility.Visible)
                    throw new Exception("Return to explicit project");
                Snapshot("project-home");
                demo.Scope = "";
                demo.Fresh("");
                Reload();
                await CheckMenus("dark");
                var a = Sessions[0];
                var b = Sessions[1];
                views[0].Edit.Text = "草稿 A";
                Activate(1, true);
                views[1].Edit.Text = "草稿 B";
                if (a.Draft != "草稿 A" || b.Draft != "草稿 B")
                    throw new Exception("Draft isolation");
                a.Running = true;
                a.Activity = "测试后台任务";
                a.TurnId = "test";
                for (int i = 0; i < 30; i++)
                    Activate(i % 2, false);
                if (!a.Running || views[0].Root.IsVisible || !views[1].Root.IsVisible)
                    throw new Exception("Tabs");
                a.Running = false;
                a.Activity = "";
                a.TurnId = "";
                a.Changed();
                Toggle();
                await Task.Delay(160);
                if (!views.All(v => v.Root.IsVisible) || views[0].Edit.Text != "草稿 A")
                    throw new Exception("Split");
                foreach (var s in Sessions)
                {
                    s.Draft = "";
                    s.Lines.Add(new Line("user", "OK"));
                    s.Lines.Add(new Line("agent", "OK"));
                    s.Reset();
                }

                Snapshot("split");
                foreach (var s in Sessions)
                    s.Fresh("");
                Toggle();
                Light = true;
                Build();
                await Task.Delay(130);
                Snapshot("light");
                await CheckMenus("light");
                File.WriteAllText(Path.Combine(store, "result.txt"), "30 switches, isolated drafts, split panes, background state, dark/light menus, search, selection and dialog cancel OK");
            }
            catch (Exception e)
            {
                File.WriteAllText(Path.Combine(store, "result.txt"), e.ToString());
                Environment.ExitCode = 1;
            }
            finally
            {
                Win.Close();
            }
        }

        void Snapshot(string name)
        {
            root.UpdateLayout();
            var image = new RenderTargetBitmap((int)root.ActualWidth, (int)root.ActualHeight, 96, 96, PixelFormats.Pbgra32);
            image.Render(root);
            var encoder = new PngBitmapEncoder();
            encoder.Frames.Add(BitmapFrame.Create(image));
            using (var f = File.Create(Path.Combine(store, name + ".png")))
                encoder.Save(f);
        }
    }

    static class Program
    {
        [DllImport("user32.dll")]
        static extern bool SetProcessDPIAware();
        [DllImport("user32.dll")]
        static extern bool PostMessage(IntPtr h, int msg, int w, int l);
        [DllImport("user32.dll")]
        static extern IntPtr FindWindow(string cls, string name);
        [STAThread]
        static void Main(string[] args)
        {
            SetProcessDPIAware();
            bool test = args.Contains("--ui-test") || args.Contains("--read-test");
            bool first;
            using (var gate = new System.Threading.Mutex(true, @"Local\CodexHubNext" + (test ? ".Test" : ""), out first))
            {
                if (!first)
                {
                    PostMessage(FindWindow(null, "Codex Hub Next"), 0x8034, 0, 0);
                    return;
                }

                try
                {
                    System.Windows.Media.RenderOptions.ProcessRenderMode = System.Windows.Interop.RenderMode.SoftwareOnly;
                    var app = new Application();
                    var shell = new Shell(args);
                    shell.Win.SourceInitialized += (o, e) =>
                    {
                        var src = (System.Windows.Interop.HwndSource)PresentationSource.FromVisual(shell.Win);
                        src.AddHook(delegate (IntPtr h, int msg, IntPtr w, IntPtr l, ref bool handled)
                        {
                            if (msg == 0x8034)
                            {
                                shell.Show();
                                handled = true;
                            }

                            return IntPtr.Zero;
                        });
                    };
                    app.Run(shell.Win);
                }
                catch (Exception ex)
                {
                    if (test)
                        File.WriteAllText(Path.Combine(AppDomain.CurrentDomain.BaseDirectory, "preview", "result.txt"), ex.ToString());
                    else
                        MessageBox.Show("工作台遇到异常\n" + ex.Message, "Codex Hub Next");
                    Environment.ExitCode = 1;
                }
            }
        }
    }
}
