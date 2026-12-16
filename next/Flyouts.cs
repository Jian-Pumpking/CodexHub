using System;
using System.Linq;
using System.Windows;
using System.Windows.Controls;
using System.Windows.Controls.Primitives;
using System.Windows.Input;
using System.Windows.Markup;
using System.Windows.Media;
using System.Windows.Media.Effects;
using System.Windows.Threading;
using System.Collections.Generic;
using System.IO;

namespace HubNext
{
    sealed partial class Shell
    {
        public sealed class Choice
        {
            public readonly string Name, Detail, Icon;
            public readonly bool Selected;
            public bool Historical;
            public readonly Action Select;
            public Choice(string name, string detail, string icon, bool selected, Action select)
            {
                Name = name;
                Detail = detail;
                Icon = icon;
                Selected = selected;
                Select = select;
            }
        }

        Grid flyout;
        Action dismiss;
        bool showingDialog;
        TextBox projectSearch;
        readonly List<Button> menuRows = new List<Button>();
        string Surface
        {
            get
            {
                return Light ? "#FFFFFF" : "#1C1F25";
            }
        }

        string Outline
        {
            get
            {
                return Light ? "#D5DBE6" : "#393E48";
            }
        }

        void SetThemeResources()
        {
            string bar = @"<Style xmlns='http://schemas.microsoft.com/winfx/2006/xaml/presentation'
              xmlns:x='http://schemas.microsoft.com/winfx/2006/xaml' TargetType='ScrollBar'>
              <Style.Triggers><Trigger Property='Orientation' Value='Vertical'>
              <Setter Property='Width' Value='10'/><Setter Property='MinWidth' Value='0'/>
              <Setter Property='Background' Value='Transparent'/>
              <Setter Property='Template'><Setter.Value><ControlTemplate TargetType='ScrollBar'>
              <Grid Background='Transparent' Margin='1,3'>
                <Track x:Name='PART_Track' Orientation='Vertical' IsDirectionReversed='True' Focusable='False'>
                  <Track.DecreaseRepeatButton><RepeatButton Command='ScrollBar.PageUpCommand' Focusable='False'>
                    <RepeatButton.Template><ControlTemplate TargetType='RepeatButton'><Border Background='Transparent'/></ControlTemplate></RepeatButton.Template>
                  </RepeatButton></Track.DecreaseRepeatButton>
                  <Track.Thumb><Thumb MinHeight='18'><Thumb.Template><ControlTemplate TargetType='Thumb'>
                    <Border Background='Transparent'><Border x:Name='rail' Margin='2,0' CornerRadius='3' Background='@thumb'/></Border>
                    <ControlTemplate.Triggers>
                      <Trigger Property='IsMouseOver' Value='True'><Setter TargetName='rail' Property='Margin' Value='1,0'/><Setter TargetName='rail' Property='Background' Value='@hot'/></Trigger>
                      <Trigger Property='IsDragging' Value='True'><Setter TargetName='rail' Property='Background' Value='@hot'/></Trigger>
                    </ControlTemplate.Triggers>
                  </ControlTemplate></Thumb.Template></Thumb></Track.Thumb>
                  <Track.IncreaseRepeatButton><RepeatButton Command='ScrollBar.PageDownCommand' Focusable='False'>
                    <RepeatButton.Template><ControlTemplate TargetType='RepeatButton'><Border Background='Transparent'/></ControlTemplate></RepeatButton.Template>
                  </RepeatButton></Track.IncreaseRepeatButton>
                </Track>
              </Grid></ControlTemplate></Setter.Value></Setter></Trigger></Style.Triggers></Style>";
            Win.Resources[typeof(ScrollBar)] = XamlReader.Parse(bar.Replace("@thumb", Light ? "#BBC4D3" : "#484F5C").Replace("@hot", Soft));
            var tips = new Style(typeof(ToolTip));
            tips.Setters.Add(new Setter(Control.BackgroundProperty, B(Surface)));
            tips.Setters.Add(new Setter(Control.ForegroundProperty, B(Ink)));
            tips.Setters.Add(new Setter(Control.BorderBrushProperty, B(Outline)));
            tips.Setters.Add(new Setter(Control.PaddingProperty, M(11, 7)));
            tips.Setters.Add(new Setter(Control.FontFamilyProperty, Win.FontFamily));
            tips.Setters.Add(new Setter(Control.FontSizeProperty, 12.0));
            Win.Resources[typeof(ToolTip)] = tips;
        }

        // Keep menus inside the client surface to avoid a second white HWND on Windows.
        Grid Layer(bool dialog)
        {
            var layer = new Grid
            {
                Background = dialog ? B(Light ? "#50202B40" : "#8F06080C") : Brushes.Transparent
            };
            Grid.SetRowSpan(layer, 2);
            Grid.SetColumnSpan(layer, 2);
            Panel.SetZIndex(layer, 100);
            KeyboardNavigation.SetTabNavigation(layer, KeyboardNavigationMode.Cycle);
            KeyboardNavigation.SetControlTabNavigation(layer, KeyboardNavigationMode.Cycle);
            root.Children.Add(layer);
            flyout = layer;
            showingDialog = dialog;
            return layer;
        }

        Border SurfaceBox(UIElement body, double width)
        {
            var card = Box(body, Surface, 13, Outline, 8, 8);
            card.Width = width;
            card.Effect = new DropShadowEffect
            {
                Color = Colors.Black,
                BlurRadius = 21,
                ShadowDepth = 5,
                Direction = 270,
                Opacity = Light ? .15 : .38
            };
            return card;
        }

        void RemoveLayer(Grid layer, IInputElement previous)
        {
            root.Children.Remove(layer);
            flyout = null;
            showingDialog = false;
            dismiss = null;
            projectSearch = null;
            menuRows.Clear();
            if (previous != null && Win.IsActive)
                Keyboard.Focus(previous);
        }

        void LayerKey(KeyEventArgs e)
        {
            if (e.Key == Key.Escape)
            {
                e.Handled = true;
                dismiss();
                return;
            }

            if (showingDialog)
                return;
            if (e.Key == Key.O && Keyboard.Modifiers == ModifierKeys.Control && projectSearch != null)
            {
                e.Handled = true;
                dismiss();
                Folder(Current);
                return;
            }

            var focused = Keyboard.FocusedElement as Button;
            int idx = menuRows.IndexOf(focused);
            if (e.Key == Key.Enter && Keyboard.FocusedElement == projectSearch && projectSearch != null)
            {
                e.Handled = true;
                if (string.IsNullOrWhiteSpace(projectSearch.Text))
                {
                    dismiss();
                    return;
                }

                if (menuRows.Count > 0)
                    menuRows[0].RaiseEvent(new RoutedEventArgs(Button.ClickEvent));
                return;
            }

            if ((e.Key == Key.Down || e.Key == Key.Up) && menuRows.Count > 0)
            {
                int dest = idx < 0 ? (e.Key == Key.Down ? 0 : menuRows.Count - 1) : (idx + (e.Key == Key.Down ? 1 : -1) + menuRows.Count) % menuRows.Count;
                e.Handled = true;
                if (idx == 0 && e.Key == Key.Up && projectSearch != null)
                {
                    projectSearch.Focus();
                    return;
                }

                menuRows[dest].Focus();
                menuRows[dest].BringIntoView();
            }
        }

        static readonly ControlTemplate RowTemplate = (ControlTemplate)XamlReader.Parse(@"<ControlTemplate xmlns='http://schemas.microsoft.com/winfx/2006/xaml/presentation'
               xmlns:x='http://schemas.microsoft.com/winfx/2006/xaml' TargetType='Button'>
              <Border x:Name='panel' Background='{TemplateBinding Background}' BorderBrush='Transparent'
                      BorderThickness='1' CornerRadius='7' Padding='{TemplateBinding Padding}'>
                <ContentPresenter VerticalAlignment='Center' HorizontalAlignment='Stretch'/>
              </Border>
              <ControlTemplate.Triggers>
                <Trigger Property='IsMouseOver' Value='True'><Setter TargetName='panel' Property='Background' Value='#247996BD'/></Trigger>
                <Trigger Property='IsKeyboardFocused' Value='True'><Setter TargetName='panel' Property='BorderBrush' Value='#865681C5'/></Trigger>
                <Trigger Property='IsPressed' Value='True'><Setter TargetName='panel' Property='Background' Value='#447996BD'/></Trigger>
              </ControlTemplate.Triggers>
            </ControlTemplate>");
        Button ChoiceButton(Choice choice, int index)
        {
            bool chosen = choice.Selected;
            var color = chosen ? Accent(index) : Soft;
            var grid = GridOf("28,*,24", "*");
            FrameworkElement symbol = choice.Icon == "folder" ? (FrameworkElement)FolderIcon(16, color) : Glyph(choice.Icon, 15, color);
            symbol.HorizontalAlignment = HorizontalAlignment.Left;
            Put(grid, symbol);
            var lines = Put(grid, new StackPanel { VerticalAlignment = VerticalAlignment.Center }, 0, 1);
            var name = Put(lines, Txt(choice.Name, 13, chosen ? Accent(index) : Ink, true));
            if (choice.Detail != "")
            {
                var path = Put(lines, Txt(choice.Detail, 11.5, Soft));
                path.Margin = new Thickness(0, 2, 0, 0);
                path.TextTrimming = TextTrimming.CharacterEllipsis;
            }

            if (chosen)
                Put(grid, Glyph("\uE73E", 14, Accent(index)), 0, 2).HorizontalAlignment = HorizontalAlignment.Right;
            var b = Btn(grid, () =>
            {
                if (dismiss == null)
                    return;
                dismiss();
                choice.Select();
            }, chosen ? Tint(index) : "Transparent", choice.Detail != "" ? 54 : 37, 11);
            b.Template = RowTemplate;
            b.FocusVisualStyle = null;
            b.Margin = M(0, 1);
            System.Windows.Automation.AutomationProperties.SetName(b, choice.Name + " " + choice.Detail);
            if (choice.Detail != "" || choice.Name.Length > 23)
            {
                var tooltip = Txt(choice.Detail != "" ? choice.Detail : choice.Name, 12);
                tooltip.TextWrapping = TextWrapping.Wrap;
                tooltip.MaxWidth = 510;
                b.ToolTip = tooltip;
            }

            return b;
        }

        public void Options(Button anchor, string title, List<Choice> choices, int index, bool projects = false)
        {
            if (flyout != null || !anchor.IsVisible)
                return;
            var layer = Layer(false);
            dismiss = () => RemoveLayer(layer, anchor);
            layer.PreviewMouseDown += (s, e) =>
            {
                if (e.OriginalSource == layer)
                {
                    e.Handled = true;
                    dismiss();
                }
            };
            var body = GridOf("*", "Auto,Auto,*,Auto");
            var card = Put(layer, SurfaceBox(body, projects ? 366 : 286));
            card.VerticalAlignment = VerticalAlignment.Top;
            card.HorizontalAlignment = HorizontalAlignment.Left;
            var pos = anchor.TranslatePoint(new Point(0, 0), root);
            double x = projects ? pos.X : pos.X + anchor.ActualWidth / 2 - card.Width / 2;
            x = Math.Max(9, Math.Min(x, root.ActualWidth - card.Width - 10));
            double below = pos.Y + anchor.ActualHeight + 5;
            double room = projects ? root.ActualHeight - below - 12 : pos.Y - 15;
            card.MaxHeight = Math.Max(130, Math.Min(room, projects ? 467 : 412));
            var hdr = Put(body, GridOf("*,Auto", "*"));
            hdr.Margin = new Thickness(11, 4, 9, 8);
            Put(hdr, Txt(title, 13, Ink, true));
            Put(hdr, Txt(Sessions[index].Label, 11.5, Accent(index), true), 0, 1);
            var list = new StackPanel();
            var scroller = Put(body, new ScrollViewer { Content = list, VerticalScrollBarVisibility = ScrollBarVisibility.Auto, HorizontalScrollBarVisibility = ScrollBarVisibility.Disabled, Focusable = false }, 2);
            bool showHistory = false;
            Action<string> render = keyword =>
            {
                list.Children.Clear();
                menuRows.Clear();
                bool divided = false;
                bool historyHeading = false;
                foreach (var c in choices)
                {
                    if (c.Historical && keyword == "" && !showHistory)
                        continue;
                    if ((c.Name + " " + c.Detail).IndexOf(keyword, StringComparison.OrdinalIgnoreCase) < 0)
                        continue;
                    if (c.Historical && !historyHeading)
                    {
                        historyHeading = true;
                        Put(list, Txt("历史目录", 11.5, Soft, true)).Margin = new Thickness(11, 8, 0, 5);
                    }
                    else if (projects && !c.Historical && c.Icon == "folder" && !divided)
                    {
                        divided = true;
                        var tag = Put(list, Txt(keyword == "" ? "项目文件夹" : "搜索结果", 11.5, Soft, true));
                        tag.Margin = new Thickness(11, 8, 0, 5);
                    }

                    var b = Put(list, ChoiceButton(c, index));
                    menuRows.Add(b);
                }

                if (menuRows.Count == 0)
                {
                    var none = Put(list, Txt("没有匹配的项目", 12, Soft));
                    none.Margin = M(12, 18);
                }

                scroller.ScrollToTop();
            };
            render("");
            if (projects)
            {
                var search = GridOf("Auto,*,Auto", "*");
                var field = Put(body, Box(search, Bg, 7, Outline, 10, 4), 1);
                field.Margin = new Thickness(3, 0, 3, 6);
                field.Height = 35;
                Put(search, Glyph("\uE721", 14, Soft));
                var stack = Put(search, new Grid { Margin = M(8) }, 0, 1);
                var hint = Put(stack, Txt("搜索项目、路径或历史目录", 12.5, Soft));
                hint.IsHitTestVisible = false;
                var input = projectSearch = Put(stack, Plain("", 13));
                input.IsReadOnly = false;
                input.TextWrapping = TextWrapping.NoWrap;
                input.VerticalContentAlignment = VerticalAlignment.Center;
                System.Windows.Automation.AutomationProperties.SetName(input, "搜索项目");
                var clear = Put(search, Btn(Glyph("\uE711", 11, Soft), () =>
                {
                    input.Clear();
                    input.Focus();
                }, null, 23, 4, "清除"), 0, 2);
                clear.Visibility = Visibility.Collapsed;
                input.TextChanged += (s, e) =>
                {
                    clear.Visibility = Vis(input.Text != "");
                    hint.Visibility = Vis(input.Text == "");
                    render(input.Text.Trim());
                };
                input.GotKeyboardFocus += (s, e) => field.BorderBrush = B(Accent(index));
                input.LostKeyboardFocus += (s, e) => field.BorderBrush = B(Outline);
                var add = GridOf("28,*,Auto", "*");
                Put(add, Glyph("\uE710", 14, Accent(index)));
                Put(add, Txt("选择本地文件夹…", 13, Accent(index), true), 0, 1);
                Put(add, Txt("Ctrl + O", 11, Soft), 0, 2);
                var addButton = Btn(add, () =>
                {
                    dismiss();
                    Folder(Sessions[index]);
                }, null, 36, 11);
                addButton.Template = RowTemplate;
                var actions = GridOf("*,Auto", "*");
                Put(actions, addButton);
                if (choices.Any(c => c.Historical))
                {
                    var label = Txt("显示历史目录", 12, Soft);
                    Put(actions, Btn(label, () =>
                    {
                        showHistory = !showHistory;
                        label.Text = showHistory ? "收起历史目录" : "显示历史目录";
                        input.Clear();
                        render("");
                        input.Focus();
                        if (showHistory)
                            scroller.ScrollToBottom();
                    }, null, 36, 9), 0, 1);
                }
                var bottom = Put(body, Box(actions, Surface, 0, Outline), 3);
                bottom.Margin = new Thickness(2, 5, 2, 0);
                bottom.BorderThickness = new Thickness(0, 1, 0, 0);
                bottom.Padding = new Thickness(0, 4, 0, 0);
            }

            card.Measure(new Size(card.Width, card.MaxHeight));
            card.Margin = new Thickness(x, projects ? below : Math.Max(8, pos.Y - card.DesiredSize.Height - 6), 0, 0);
            layer.UpdateLayout();
            if (projectSearch != null)
                projectSearch.Focus();
            else if (menuRows.Count > 0)
            {
                int sel = choices.FindIndex(c => c.Selected);
                var target = menuRows[Math.Max(sel, 0)];
                target.Focus();
                target.BringIntoView();
            }
        }

        // The dialog and its focus loop live inside the existing window.
        bool Dialog(string title, string text, string action, string cancel, int index, bool compact)
        {
            if (flyout != null)
                return false;
            var previous = Keyboard.FocusedElement;
            var layer = Layer(true);
            var frame = new DispatcherFrame();
            bool answer = false;
            dismiss = () =>
            {
                frame.Continue = false;
            };
            var grid = GridOf("*", "Auto,*,Auto");
            var card = Put(layer, SurfaceBox(grid, Math.Min(compact ? 444 : 760, root.ActualWidth - 44)));
            card.VerticalAlignment = VerticalAlignment.Center;
            card.HorizontalAlignment = HorizontalAlignment.Center;
            card.MaxHeight = Math.Min(root.ActualHeight - 56, compact ? 396 : 588);
            card.Padding = M(20, 16);
            var head = Put(grid, GridOf("Auto,*,Auto", "*"));
            head.Margin = new Thickness(0, 0, 0, 15);
            Put(head, Box(Glyph(action != "" ? "\uE72E" : "\uE946", 16, Accent(index)), Tint(index), 8, null, 9, 9));
            Put(head, Txt(title, 16, Ink, true), 0, 1).Margin = M(11);
            Put(head, Btn(Glyph("\uE711", 12, Soft), dismiss, null, 30, 9, "关闭"), 0, 2);
            var output = Plain(text, compact ? 14 : 13);
            output.FontFamily = compact ? Win.FontFamily : new FontFamily("Consolas, Microsoft YaHei UI");
            output.VerticalScrollBarVisibility = ScrollBarVisibility.Auto;
            output.MinHeight = 46;
            output.Padding = M(2, 3);
            TextBlock.SetLineHeight(output, compact ? 23 : 21);
            Put(grid, Box(output, compact ? Surface : Bg, 8, compact ? null : Edge, compact ? 0 : 12, compact ? 2 : 10), 1);
            var buttons = Put(grid, Row(), 2);
            buttons.HorizontalAlignment = HorizontalAlignment.Right;
            buttons.Margin = new Thickness(0, 18, 0, 2);
            var back = Put(buttons, Btn(Txt(cancel, 13, Ink, true), dismiss, Raised, 35, 18));
            if (action != "")
            {
                var accept = Put(buttons, Btn(Txt(action, 13, "White", true), () =>
                {
                    answer = true;
                    dismiss();
                }, Solid(index), 35, 18));
                accept.Margin = new Thickness(9, 0, 0, 0);
            }

            layer.UpdateLayout();
            back.Focus();
            try
            {
                Dispatcher.PushFrame(frame);
            }
            finally
            {
                RemoveLayer(layer, previous);
            }

            return answer;
        }

        async System.Threading.Tasks.Task CheckMenus(string theme)
        {
            var x = Current;
            var paths = new[]
            {
                "项目周报",
                "云端笔记",
                "日历工具",
                "旅行相册",
                "团队文档",
                "工作流",
                "代码示例",
                "表格导出",
                "报表工具",
                "移动端",
                "数据可视化",
                "开发记录",
                "客户管理"
            };
            x.ManualDirs.AddRange(paths.Select(name => @"D:\Demo\Projects\" + name));
            x.Scope = x.Folder = @"D:\Demo\Codex Hub Next";
            x.ManualDirs.Insert(0, x.Folder);
            x.Names.Add(new KeyValuePair<string, string>(x.Folder, "工作台"));
            x.Names.Add(new KeyValuePair<string, string>(x.Folder, "工作台 · 设计"));
            x.KnownDirs.Add(@"D:\Demo\历史文档");
            x.Models = new List<string>
            {
                "模型 01",
                "模型 02",
                "模型 03",
                "模型 04",
                "模型 05",
                "模型 06",
                "模型 07",
                "模型 08",
                "模型 09",
                "模型 10",
                "模型 11",
                "模型 12"
            };
            x.Model = x.Models[1];
            SideState();
            views[Active].Update();
            root.UpdateLayout();
            ChooseFolder();
            if (flyout == null || menuRows.Count < 10)
                throw new InvalidOperationException("Missing projects");
            await System.Threading.Tasks.Task.Delay(100);
            Snapshot("projects-" + theme);
            if (menuRows.Count != paths.Length + 3)
                throw new InvalidOperationException("Unexpected historical directory or missing project alias");
            projectSearch.Text = "工作台";
            if (menuRows.Count != 2)
                throw new InvalidOperationException("Missing alias");
            x.ScopeName = "工作台 · 设计";
            if (x.Display(x.Scope) != x.ScopeName)
                throw new InvalidOperationException("Wrong project label");
            x.ScopeName = "";
            projectSearch.Text = "历史文档";
            if (menuRows.Count != 1)
                throw new InvalidOperationException("Hidden history not searchable");
            projectSearch.Text = "周报";
            root.UpdateLayout();
            if (menuRows.Count != 1)
                throw new InvalidOperationException("Search mismatch");
            projectSearch.Text = "XYZ-never";
            if (menuRows.Count != 0)
                throw new InvalidOperationException("Empty search");
            dismiss();
            views[Active].ChooseModel();
            await System.Threading.Tasks.Task.Delay(70);
            if (menuRows.Count != 13)
                throw new InvalidOperationException("Model menu");
            Snapshot("models-" + theme);
            menuRows[2].RaiseEvent(new RoutedEventArgs(Button.ClickEvent));
            if (flyout != null || x.Model != "模型 02")
                throw new InvalidOperationException("Model selection");
            views[Active].Permissions();
            await System.Threading.Tasks.Task.Delay(70);
            if (menuRows.Count != 2)
                throw new InvalidOperationException("Permissions");
            Snapshot("permissions-" + theme);
            dismiss();
            Exception testError = null;
            var snapshotOp = Win.Dispatcher.BeginInvoke(DispatcherPriority.Background, new Action(() =>
            {
                try
                {
                    Snapshot("confirmation-" + theme);
                }
                catch (Exception err)
                {
                    testError = err;
                }
                finally
                {
                    if (dismiss != null)
                        dismiss();
                }
            }));
            if (Ask("允许在以下项目内直接读写文件？\n\n" + x.Folder + "\n\n仅对此会话有效。超出范围的操作还需确认。", "项目权限 · " + x.Label, "允许写入", Active) || testError != null)
                throw new InvalidOperationException("Dialog cancel", testError);
            await snapshotOp.Task;
            if (theme == "light")
            {
                Win.Width = Win.MinWidth;
                Win.Height = Win.MinHeight;
                await System.Threading.Tasks.Task.Delay(150);
                root.UpdateLayout();
                ChooseFolder();
                root.UpdateLayout();
                var popup = (Border)flyout.Children[0];
                if (popup.Margin.Top + popup.ActualHeight > root.ActualHeight || popup.ActualWidth > root.ActualWidth)
                    throw new InvalidOperationException("Popup clipping");
                Snapshot("projects-compact");
                dismiss();
            }

            x.ManualDirs.Clear();
            x.Names.Clear();
            x.KnownDirs.Clear();
            x.Scope = "";
            x.Models.Clear();
            x.Model = "";
            views[Active].Update();
        }
    }
}
