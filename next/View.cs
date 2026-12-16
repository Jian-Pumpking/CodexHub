using System;
using System.IO;
using System.Linq;
using System.Windows;
using System.Windows.Media;
using System.Windows.Controls;
using System.Windows.Input;
using System.Windows.Media.Imaging;
using System.Windows.Markup;
using System.Windows.Threading;
using System.Collections.Generic;
using Obj = System.Collections.Generic.Dictionary<string, object>;
using Path = System.IO.Path;

namespace HubNext
{
    class UI
    {
        public static bool Light = false;
        public static string Bg
        {
            get
            {
                return Light ? "#F9FAFC" : "#131518";
            }
        }

        public static string Side
        {
            get
            {
                return Light ? "#F0F2F6" : "#101114";
            }
        }

        public static string Card
        {
            get
            {
                return Light ? "#FFFFFF" : "#1D2025";
            }
        }

        public static string Raised
        {
            get
            {
                return Light ? "#E7EBF2" : "#272B32";
            }
        }

        public static string Edge
        {
            get
            {
                return Light ? "#DCE1EA" : "#2B2F36";
            }
        }

        public static string Ink
        {
            get
            {
                return Light ? "#202735" : "#F0F2F6";
            }
        }

        public static string Soft
        {
            get
            {
                return Light ? "#5F6B81" : "#9CA5B5";
            }
        }

        public static string Green
        {
            get
            {
                return Light ? "#097764" : "#53D7B1";
            }
        }

        public static string Warn
        {
            get
            {
                return Light ? "#9F460F" : "#FFBA75";
            }
        }

        public static string Accent(int i)
        {
            return i == 0 ? (Light ? "#245BC7" : "#8CB7FF") : Green;
        }

        public static string Tint(int i)
        {
            return i == 0 ? (Light ? "#E5EDFE" : "#1E2D45") : (Light ? "#D9F3EC" : "#16332F");
        }

        public static string Solid(int i)
        {
            return i == 0 ? "#316DE3" : "#0D8B75";
        }

        public static Brush B(string hex)
        {
            var b = (SolidColorBrush)new BrushConverter().ConvertFromString(hex);
            b.Freeze();
            return b;
        }

        public static Thickness M(double x, double y = 0)
        {
            return new Thickness(x, y, x, y);
        }

        public static T Put<T>(Panel parent, T child, int row = 0, int column = 0)
            where T : UIElement
        {
            Grid.SetRow(child, row);
            Grid.SetColumn(child, column);
            parent.Children.Add(child);
            return child;
        }

        public static Grid GridOf(string cols, string rows)
        {
            var g = new Grid();
            var cv = new GridLengthConverter();
            foreach (var w in cols.Split(','))
                g.ColumnDefinitions.Add(new ColumnDefinition { Width = (GridLength)cv.ConvertFromString(w) });
            foreach (var h in rows.Split(','))
                g.RowDefinitions.Add(new RowDefinition { Height = (GridLength)cv.ConvertFromString(h) });
            return g;
        }

        public static StackPanel Row()
        {
            return new StackPanel
            {
                Orientation = Orientation.Horizontal,
                VerticalAlignment = VerticalAlignment.Center
            };
        }

        public static Border Box(UIElement el, string fill, int rad = 0, string edge = null, double px = 0, double py = 0)
        {
            return new Border
            {
                Child = el,
                Background = B(fill),
                CornerRadius = new CornerRadius(rad),
                BorderBrush = B(edge ?? fill),
                BorderThickness = new Thickness(edge == null ? 0 : 1),
                Padding = M(px, py)
            };
        }

        public static TextBlock Txt(string t, double size = 13, string color = null, bool bold = false)
        {
            return new TextBlock
            {
                Text = t,
                FontSize = size,
                Foreground = B(color ?? Ink),
                FontWeight = bold ? FontWeights.SemiBold : FontWeights.Normal,
                VerticalAlignment = VerticalAlignment.Center,
                TextTrimming = TextTrimming.CharacterEllipsis
            };
        }

        public static TextBlock Glyph(string t, int size = 15, string c = null)
        {
            var a = Txt(t, size, c);
            a.FontFamily = new FontFamily("Segoe MDL2 Assets");
            return a;
        }

        public static Viewbox FolderIcon(int size, string c)
        {
            var p = new System.Windows.Shapes.Path
            {
                Data = Geometry.Parse("M1,4 L8,4 10,6 19,6 19,17 1,17 Z M1,9 L19,9"),
                Stroke = B(c),
                StrokeThickness = 1.6,
                StrokeLineJoin = PenLineJoin.Round
            };
            return new Viewbox
            {
                Child = p,
                Width = size,
                Height = size,
                VerticalAlignment = VerticalAlignment.Center
            };
        }

        public static Button Btn(object content, Action fn, string fill = null, double h = 32, double px = 10, string tip = null)
        {
            var x = new Button
            {
                Content = content,
                Cursor = Cursors.Hand,
                ToolTip = tip,
                Foreground = B(Ink),
                Background = B(fill ?? "Transparent"),
                BorderThickness = new Thickness(0),
                Height = h,
                Padding = M(px),
                HorizontalContentAlignment = HorizontalAlignment.Center,
                VerticalContentAlignment = VerticalAlignment.Center
            };
            x.Template = Template;
            x.Click += (s, e) =>
            {
                e.Handled = true;
                fn();
            };
            return x;
        }

        static readonly ControlTemplate Template = (ControlTemplate)XamlReader.Parse(@"<ControlTemplate xmlns='http://schemas.microsoft.com/winfx/2006/xaml/presentation' xmlns:x='http://schemas.microsoft.com/winfx/2006/xaml' TargetType='Button'>
      <Border x:Name='tile' CornerRadius='7' Background='{TemplateBinding Background}' BorderBrush='Transparent' BorderThickness='1' Padding='{TemplateBinding Padding}'>
        <ContentPresenter HorizontalAlignment='{TemplateBinding HorizontalContentAlignment}' VerticalAlignment='Center'/>
      </Border><ControlTemplate.Triggers>
      <Trigger Property='IsMouseOver' Value='True'><Setter TargetName='tile' Property='BorderBrush' Value='#607D94B8'/><Setter TargetName='tile' Property='Opacity' Value='0.8'/></Trigger>
      <Trigger Property='IsKeyboardFocused' Value='True'><Setter TargetName='tile' Property='BorderBrush' Value='#5585DF'/></Trigger>
      <Trigger Property='IsPressed' Value='True'><Setter TargetName='tile' Property='Opacity' Value='0.6'/></Trigger>
      <Trigger Property='IsEnabled' Value='False'><Setter TargetName='tile' Property='Opacity' Value='0.45'/></Trigger>
      </ControlTemplate.Triggers></ControlTemplate>");
        public static Button ActionBtn(string icon, string label, Action act, string fill = null, string color = null, double h = 32, string tip = null)
        {
            var r = Row();
            if (icon != "")
                Put(r, Glyph(icon, 14, color));
            if (label != "")
            {
                var t = Put(r, Txt(label, 12.5, color, true));
                if (icon != "")
                    t.Margin = new Thickness(7, 0, 0, 0);
            }

            return Btn(r, act, fill, h, 10, tip);
        }

        public static Visibility Vis(bool v)
        {
            return v ? Visibility.Visible : Visibility.Collapsed;
        }

        public static TextBox Plain(string text, int size = 14)
        {
            return new TextBox
            {
                Text = text,
                FontSize = size,
                Background = Brushes.Transparent,
                BorderThickness = new Thickness(0),
                Foreground = B(Ink),
                CaretBrush = B(Ink),
                SelectionBrush = B("#528CFA"),
                TextWrapping = TextWrapping.Wrap,
                IsReadOnly = true,
                IsReadOnlyCaretVisible = false,
                Padding = new Thickness(0)
            };
        }

        public static string Leaf(string folder)
        {
            if (folder == "")
                return "选择项目";
            string name = Path.GetFileName(folder.TrimEnd('\\'));
            return string.IsNullOrEmpty(name) ? folder : name;
        }
    }

    sealed class Pane : UI
    {
        readonly Shell app;
        public readonly Session S;
        public Grid Root;
        public TextBox Edit;
        StackPanel log, band;
        ScrollViewer scroll;
        TextBlock title, project, activity, hint, quota;
        Border compose, empty;
        Button send, model, security, changes, reconnect;
        public Button BackButton;
        TextBlock sendIcon, modelName;
        Dictionary<Line, TextBox> blocks = new Dictionary<Line, TextBox>();
        DispatcherTimer flush;
        HashSet<Line> pending = new HashSet<Line>();
        bool restoring, wasRunning;
        string accent;
        int n;
        public Pane(Shell w, Session s)
        {
            app = w;
            S = s;
            n = S.Index;
            accent = Accent(n);
            Root = GridOf("*", "58,*,Auto,Auto,Auto,34");
            Root.Background = B(Bg);
            Root.PreviewMouseDown += (o, e) => app.Activate(n, false);
            Root.GotKeyboardFocus += (o, e) => app.Activate(n, false);
            var head = GridOf("Auto,*,Auto", "*");
            head.Margin = M(20);
            var leading = Put(head, Row());
            BackButton = Put(leading, ActionBtn("\uE72B", "返回", () => app.Back(S), Tint(n), accent, 32, "返回会话列表  (Alt + ←)"));
            BackButton.Margin = new Thickness(0, 0, 10, 0);
            var status = Put(leading, Box(Txt(S.Badge, 12, "White", true), Solid(n), 7, null, 8, 4));
            status.VerticalAlignment = VerticalAlignment.Center;
            var heading = Put(head, new StackPanel { Margin = M(11), VerticalAlignment = VerticalAlignment.Center }, 0, 1);
            title = Put(heading, Txt("", 14, Ink, true));
            project = Put(heading, Txt("", 11, Soft));
            var tools = Put(head, Row(), 0, 2);
            changes = Put(tools, ActionBtn("\uE70F", "改动", () => app.Review(S), null, Soft, 30, "查看本轮文件差异"));
            Put(tools, Btn(FolderIcon(16, Soft), () => app.Folder(S), null, 30, 10, "选择项目文件夹"));
            Put(Root, Box(head, Bg, 0, Edge)).BorderThickness = new Thickness(0, 0, 0, 1);
            var area = Put(Root, new Grid(), 1);
            log = new StackPanel
            {
                MaxWidth = 820,
                Margin = M(22, 14)
            };
            scroll = Put(area, new ScrollViewer { VerticalScrollBarVisibility = ScrollBarVisibility.Auto, HorizontalScrollBarVisibility = ScrollBarVisibility.Disabled, Content = log, CanContentScroll = false });
            var welcome = new StackPanel
            {
                Width = 334,
                HorizontalAlignment = HorizontalAlignment.Center,
                VerticalAlignment = VerticalAlignment.Center
            };
            var emblem = GridOf("*", "*");
            emblem.Width = 58;
            emblem.Height = 58;
            Put(emblem, Box(null, Tint(n), 17)).RenderTransform = new RotateTransform(-12, 29, 29);
            var icon = Put(emblem, Box(Glyph("\uE943", 23, "White"), Solid(n), 14));
            icon.Margin = new Thickness(6);
            ((TextBlock)icon.Child).HorizontalAlignment = HorizontalAlignment.Center;
            Put(welcome, emblem);
            var greeting = Put(welcome, Txt("今天想完成什么？", 24, Ink, true));
            greeting.Margin = M(0, 15);
            greeting.HorizontalAlignment = HorizontalAlignment.Center;
            var sub = Put(welcome, Txt("在" + S.Label + "发起任务，切换标签后仍可继续运行", 12, Soft));
            sub.HorizontalAlignment = HorizontalAlignment.Center;
            var prompts = Put(welcome, Row());
            prompts.Margin = M(0, 20);
            prompts.HorizontalAlignment = HorizontalAlignment.Center;
            Put(prompts, ActionBtn("\uE8A1", "了解项目", () => Fill("请先只读查看这个项目，概括目标、目录结构和使用方法。"), Card, Ink, 36));
            Put(prompts, ActionBtn("\uE9D5", "检查改动", () => Fill("请检查当前项目的未提交改动，列出风险和测试建议，暂时不修改文件。"), Card, Ink, 36)).Margin = M(6);
            Put(prompts, ActionBtn("\uE70F", "制定计划", () => Fill("请先阅读项目，帮我制定一个分步实施计划，目标是"), Card, Ink, 36));
            empty = Put(area, Box(new Viewbox { Stretch = Stretch.Uniform, StretchDirection = StretchDirection.DownOnly, Child = welcome }, "Transparent", 0, null, 12, 8));
            var outer = Put(Root, GridOf("*", "Auto,Auto,Auto"), 2);
            outer.Margin = M(20);
            outer.MaxWidth = 840;
            band = Put(outer, new StackPanel());
            activity = Put(outer, Txt("", 12, accent), 1);
            activity.Margin = M(4, 6);
            var inside = GridOf("*", "Auto,Auto");
            compose = Put(outer, Box(inside, Card, 14, Edge, 11, 10), 2);
            var entry = Put(inside, new Grid());
            hint = Put(entry, Txt("给" + S.Label + "发消息…", 14, Soft));
            hint.IsHitTestVisible = false;
            hint.VerticalAlignment = VerticalAlignment.Top;
            hint.Margin = new Thickness(6, 5, 0, 0);
            Edit = Put(entry, Plain(""));
            Edit.IsReadOnly = false;
            Edit.AcceptsReturn = true;
            Edit.MinHeight = 56;
            Edit.MaxHeight = 138;
            Edit.VerticalScrollBarVisibility = ScrollBarVisibility.Auto;
            Edit.Padding = M(4, 4);
            Edit.TextChanged += (o, e) =>
            {
                hint.Visibility = Vis(Edit.Text.Length == 0);
                if (!restoring)
                {
                    S.Draft = Edit.Text;
                    S.Touch();
                }

                UpdateSend();
            };
            Edit.PreviewKeyDown += (o, e) =>
            {
                if (e.Key == Key.Enter && Keyboard.Modifiers == ModifierKeys.None)
                {
                    e.Handled = true;
                    if (!S.Running && send.IsEnabled)
                        Send();
                }
            };
            Edit.GotKeyboardFocus += (o, e) => compose.BorderBrush = B(accent);
            Edit.LostKeyboardFocus += (o, e) => compose.BorderBrush = B(Edge);
            var bar = Put(inside, GridOf("*,Auto,Auto", "*"), 1);
            var mr = Row();
            Put(mr, Glyph("\uE945", 14, Soft));
            modelName = Put(mr, Txt("默认模型  ▾", 12, Ink, true));
            modelName.Margin = M(6);
            model = Put(bar, Btn(mr, ChooseModel, null, 32, 5, "使用当前账号可用的模型"));
            model.HorizontalAlignment = HorizontalAlignment.Left;
            security = Put(bar, Btn("仅查看  ▾", Permissions, null, 32, 6, "设置此会话的文件权限"), 0, 1);
            sendIcon = Glyph("\uE74A", 16, "White");
            send = Put(bar, Btn(sendIcon, Send, Solid(n), 34, 8), 0, 2);
            send.Width = 36;
            send.Margin = new Thickness(7, 0, 0, 0);
            var foot = Put(Root, GridOf("*,Auto", "*"), 5);
            foot.Margin = M(24);
            foot.MaxWidth = 840;
            quota = Put(foot, Txt("", 11.5, Soft));
            reconnect = Put(foot, ActionBtn("\uE72C", "重连", () => app.Reconnect(S), null, Soft, 28, "只重连此标签的后台服务"), 0, 1);
            flush = new DispatcherTimer
            {
                Interval = TimeSpan.FromMilliseconds(72)
            };
            flush.Tick += (o, e) => Flush();
            S.Message = Add;
            S.Reset = Restore;
            Restore();
            Update();
        }

        void Fill(string v)
        {
            if (Edit.Text.Length == 0)
                Edit.Text = v;
            Edit.Focus();
            Edit.CaretIndex = Edit.Text.Length;
        }

        public void ChooseModel()
        {
            var opts = new List<Shell.Choice>();
            opts.Add(new Shell.Choice("账号默认模型", "", "\uE713", S.Model == "", () =>
            {
                S.Model = "";
                Update();
            }));
            foreach (var m in S.Models)
            {
                string name = m;
                opts.Add(new Shell.Choice(name, "", "\uE945", S.Model == name, () =>
                {
                    S.Model = name;
                    Update();
                }));
            }

            app.Options(model, "选择模型", opts, n);
        }

        public void Permissions()
        {
            var opts = new List<Shell.Choice>();
            opts.Add(new Shell.Choice("只读", "查看与分析，不修改项目文件", "\uE72E", !S.Writable, () =>
            {
                if (S.Busy || !S.Writable)
                    return;
                S.Writable = false;
                S.Attached = false;
                Update();
            }));
            opts.Add(new Shell.Choice("项目可写", "允许直接修改所选项目的文件", "\uE70F", S.Writable, () =>
            {
                if (S.Busy || S.Writable)
                    return;
                string folder = S.Folder;
                if (app.Ask("允许在以下项目内直接读写文件？\n\n" + folder + "\n\n仅对此会话有效。超出范围的操作还需确认。", "项目权限 · " + S.Label, "允许写入", n) && folder == S.Folder && !S.Busy)
                {
                    S.Writable = true;
                    S.Attached = false;
                    Update();
                }
            }));
            app.Options(security, "文件权限", opts, n);
        }

        async void Send()
        {
            if (S.Running)
            {
                await S.Stop();
                return;
            }

            if (!S.Ready)
            {
                await S.Connect();
                return;
            }

            if (S.Folder == "" || !Directory.Exists(S.Folder))
            {
                app.Folder(S);
                return;
            }

            if (app.Sessions.Any(t => t != S && t.Running && t.Writable && S.Writable && Client.SameDir(t.Folder, S.Folder)))
            {
                S.Fail("另一账号正在改写同一项目。请等它完成，或切换为只读。");
                return;
            }

            string content = Edit.Text.Trim();
            if (content == "")
                return;
            await S.Send(content);
            if (S.Draft == "" && Edit.Text.Trim() == content)
                Edit.Clear();
        }

        public void Restore()
        {
            restoring = true;
            Edit.Text = S.Draft;
            restoring = false;
            log.Children.Clear();
            blocks.Clear();
            pending.Clear();
            flush.Stop();
            foreach (var l in S.Lines)
                Add(l, false, true);
            empty.Visibility = Vis(S.Lines.Count == 0);
            scroll.ScrollToEnd();
        }

        public void Detach()
        {
            flush.Stop();
            pending.Clear();
        }

        void Add(Line l, bool update)
        {
            Add(l, update, false);
        }

        void Add(Line l, bool update, bool batch)
        {
            if (update)
            {
                pending.Add(l);
                flush.Start();
                return;
            }

            bool user = l.Kind == "user";
            empty.Visibility = Visibility.Collapsed;
            var block = new StackPanel
            {
                Margin = new Thickness(0, 5, 0, 15)
            };
            var body = Plain(l.Text, 14);
            body.IsTabStop = false;
            body.VerticalScrollBarVisibility = ScrollBarVisibility.Disabled;
            body.PreviewMouseWheel += (o, e) =>
            {
                scroll.ScrollToVerticalOffset(scroll.VerticalOffset - e.Delta);
                e.Handled = true;
            };
            if (user)
            {
                var bubble = Box(body, Tint(n), 12, null, 14, 10);
                bubble.HorizontalAlignment = HorizontalAlignment.Right;
                bubble.Margin = new Thickness(30, 0, 0, 0);
                Put(block, bubble);
            }
            else
            {
                var top = Put(block, Row());
                top.Margin = new Thickness(0, 0, 0, 7);
                Put(top, Glyph("\uE945", 14, accent));
                Put(top, Txt(l.Kind == "notice" ? "系统" : "Codex  ·  " + S.Label, 12, accent, true)).Margin = M(7);
                Put(top, ActionBtn("\uE8C8", "", () =>
                {
                    try
                    {
                        Clipboard.SetText(l.Text);
                    }
                    catch
                    {
                        S.Fail("剪贴板正忙，请稍后重试。");
                    }
                }, null, Soft, 24, "复制内容"));
                Put(block, body);
            }

            blocks[l] = body;
            Put(log, block);
            if (!batch && (user || scroll.ScrollableHeight - scroll.VerticalOffset < 90))
                scroll.ScrollToEnd();
        }

        void Flush()
        {
            flush.Stop();
            bool follow = scroll.ScrollableHeight - scroll.VerticalOffset < 90;
            foreach (var l in pending)
            {
                TextBox b;
                if (blocks.TryGetValue(l, out b))
                    b.Text = l.Text;
            }

            pending.Clear();
            if (follow)
                scroll.ScrollToEnd();
        }

        void UpdateSend()
        {
            if (send == null)
                return;
            send.IsEnabled = S.Running ? S.TurnId != "" : !S.Busy && (!S.Ready || Edit.Text.Trim().Length > 0);
            send.ToolTip = S.Running ? "停止本轮任务" : S.Ready ? "发送 · Enter    换行 · Shift + Enter" : "重新连接";
            sendIcon.Text = S.Running ? "\uE71A" : S.Ready ? "\uE74A" : "\uE72C";
        }

        public void Update()
        {
            BackButton.Visibility = Vis(S.ThreadId != "" || S.Scope != "");
            BackButton.IsEnabled = !S.Busy;
            BackButton.ToolTip = S.Running ? "任务运行中，完成或停止后可返回" : S.ThreadId != "" ? "返回会话列表  (Alt + ←)" : "返回全部项目  (Alt + ←)";
            title.Text = S.Title;
            title.ToolTip = S.Title;
            project.Text = S.Label + "   /   " + (S.Folder == "" ? "选择项目" : S.Display(S.Folder));
            project.ToolTip = S.Folder;
            title.Foreground = B(app.Active == n ? Ink : Soft);
            modelName.Text = (S.Model == "" ? "默认模型" : Json.Short(S.Model, 21)) + "  ▾";
            model.IsEnabled = !S.Busy && S.Ready;
            security.IsEnabled = !S.Busy && S.Folder != "";
            security.Content = S.Writable ? "项目可写  ▾" : "只读  ▾";
            security.Foreground = B(S.Writable ? Warn : Soft);
            reconnect.IsEnabled = !S.Connecting && !S.Reading;
            changes.IsEnabled = S.Diff != "";
            quota.Text = (S.Plan == "" ? S.Status : S.Plan.ToUpperInvariant()) + "   " + S.Quota;
            quota.ToolTip = quota.Text;
            activity.Text = S.Activity;
            activity.ToolTip = S.Activity;
            if (S.Activity == "" && S.ThreadId != "" && !S.Owned.Contains(S.ThreadId))
                activity.Text = "来自已有会话 · 发送时会创建副本";
            if (S.Activity == "" && S.ThreadId == "" && S.Ready)
                activity.Text = "Enter 发送     Shift + Enter 换行";
            activity.Visibility = Vis(activity.Text != "");
            band.Children.Clear();
            if (S.Approvals.Count > 0)
            {
                var req = S.Approvals[0];
                var p = req.At("params");
                var r = Put(band, Row());
                Put(r, Txt("需要确认  ·  " + S.Label, 13, Warn, true));
                Put(r, ActionBtn("", "查看请求", () => app.Approve(S, req), Raised, Ink)).Margin = M(10);
                Put(r, ActionBtn("", "拒绝", () => S.Decide(req, false), null, Soft));
            }

            if (S.Fault != "")
            {
                var r = Put(band, GridOf("*,Auto", "Auto"));
                var msg = Put(r, Txt(S.Fault, 12, Warn));
                msg.TextWrapping = TextWrapping.Wrap;
                msg.MaxHeight = 66;
                msg.ToolTip = S.Fault;
                Put(r, ActionBtn("\uE711", "", () => S.Fail(""), null, Soft), 0, 1);
            }

            if (wasRunning && !S.Running && S.Draft == "")
                Edit.Clear();
            wasRunning = S.Running;
            Edit.IsReadOnly = S.Running || S.Reading;
            if (!S.Running)
                Flush();
            UpdateSend();
        }
    }
}
