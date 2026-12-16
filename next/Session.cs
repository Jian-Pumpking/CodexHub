using System;
using System.IO;
using System.Text;
using System.Runtime.InteropServices;
using System.Linq;
using System.Collections.Generic;
using System.Threading.Tasks;
using System.Windows.Threading;
using Obj = System.Collections.Generic.Dictionary<string, object>;

namespace HubNext
{
    sealed class Entry
    {
        public string Id, Name, Dir;
        public override string ToString()
        {
            return Name;
        }
    }

    sealed class Line
    {
        public string Kind, Text, Id;
        public Line(string k, string t, string id = "")
        {
            Kind = k;
            Text = t;
            Id = id;
        }
    }

    sealed class Session
    {
        public readonly int Index;
        public string Label
        {
            get
            {
                return Index == 0 ? "主账号" : "副账号";
            }
        }

        public string Badge
        {
            get
            {
                return Index == 0 ? "A" : "B";
            }
        }

        public Client Rpc;
        public string Folder = "", ThreadId = "", TurnId = "", Title = "新会话", Model = "", Quota = "", Fault = "", Status = "未连接", Activity = "", Diff = "", Identity = "", Plan = "";
        // Scope is the user's sidebar filter. Folder always belongs to the active conversation.
        public string Scope = "", ScopeName = "";
        public readonly List<string> KnownDirs = new List<string>();
        public readonly List<string> ManualDirs = new List<string>();
        // Multiple desktop projects can share a working directory. Keep their labels in sidebar order.
        public readonly List<KeyValuePair<string, string>> Names = new List<KeyValuePair<string, string>>();
        public IEnumerable<string> Labels(string path)
        {
            var dir = Normal(path);
            return Names.Where(p => string.Equals(p.Key, dir, StringComparison.OrdinalIgnoreCase)).Select(p => p.Value);
        }
        public static string Normal(string path)
        {
            if (string.IsNullOrWhiteSpace(path))
                return "";
            if (path.StartsWith(@"\\?\UNC\", StringComparison.OrdinalIgnoreCase))
                path = @"\\" + path.Substring(8);
            else if (path.StartsWith(@"\\?\", StringComparison.Ordinal))
                path = path.Substring(4);
            return path.Length > 3 ? path.TrimEnd('\\') : path;
        }

        public static bool TestFolder(string path)
        {
            return Normal(path).EndsWith(@"\HubNext-lab\empty", StringComparison.OrdinalIgnoreCase);
        }

        public string Display(string path)
        {
            var labels = Labels(path);
            if (ScopeName != "" && Client.SameDir(path, Scope) && labels.Contains(ScopeName))
                return ScopeName;
            return labels.FirstOrDefault() ?? (TestFolder(path) ? "连接测试" : UI.Leaf(Normal(path)));
        }

        [DllImport("winsqlite3.dll", CallingConvention = CallingConvention.Cdecl)]
        static extern int sqlite3_open_v2(byte[] path, out IntPtr db, int flags, IntPtr vfs);
        [DllImport("winsqlite3.dll", CallingConvention = CallingConvention.Cdecl)]
        static extern int sqlite3_close(IntPtr db);
        [DllImport("winsqlite3.dll", CallingConvention = CallingConvention.Cdecl)]
        static extern int sqlite3_exec(IntPtr db, string sql, ProjectRow row, IntPtr data, IntPtr error);
        [UnmanagedFunctionPointer(CallingConvention.Cdecl)]
        delegate int ProjectRow(IntPtr data, int count, IntPtr values, IntPtr columns);
        static string Column(IntPtr row, int col)
        {
            IntPtr ptr = Marshal.ReadIntPtr(row, IntPtr.Size * col);
            if (ptr == IntPtr.Zero)
                return "";
            int len = 0;
            while (len < 32768 && Marshal.ReadByte(ptr, len) != 0)
                len++;
            var bytes = new byte[len];
            Marshal.Copy(ptr, bytes, 0, len);
            return Encoding.UTF8.GetString(bytes);
        }

        // Optional desktop project index. Only project names/paths are read, never chat data.
        static List<KeyValuePair<string, string>> ProjectRoots(string home)
        {
            var result = new List<KeyValuePair<string, string>>();
            string file = Path.Combine(home, "state_5.sqlite");
            if (!File.Exists(file))
                return result;
            IntPtr db = IntPtr.Zero;
            try
            {
                if (sqlite3_open_v2(Encoding.UTF8.GetBytes(file + "\0"), out db, 1, IntPtr.Zero) != 0)
                    return result;
                ProjectRow read = (unused, count, row, cols) =>
                {
                    if (count < 2)
                        return 0;
                    string path = Normal(Column(row, 1)), name = Column(row, 0);
                    if (path != "" && name != "")
                        result.Add(new KeyValuePair<string, string>(path, name));
                    return 0;
                };
                const string query = "SELECT p.name,r.path FROM projects p JOIN project_roots r ON p.id=r.project_id";
                if (sqlite3_exec(db, query + " ORDER BY p.position,r.position LIMIT 500", read, IntPtr.Zero, IntPtr.Zero) != 0)
                {
                    result.Clear();
                    sqlite3_exec(db, query + " LIMIT 500", read, IntPtr.Zero, IntPtr.Zero);
                }
            }
            catch (DllNotFoundException)
            {
            }
            catch (EntryPointNotFoundException)
            {
            }
            finally
            {
                if (db != IntPtr.Zero)
                    sqlite3_close(db);
            }

            return result;
        }

        public string Draft = "";
        public bool Writable, Connecting, Ready, Reading, Running, Attached, Asleep, Unseen;
        public bool Busy
        {
            get
            {
                return Reading || Running || Connecting;
            }
        }

        public DateTime LastUse = DateTime.Now;
        public List<Entry> History = new List<Entry>();
        public List<string> Models = new List<string>();
        public List<Line> Lines = new List<Line>();
        public List<Obj> Approvals = new List<Obj>();
        public Action Changed = delegate
        {
        };
        public Action UpdatedList = delegate
        {
        };
        public Action<Line, bool> Message = delegate
        {
        };
        public Action Reset = delegate
        {
        };
        public Action Completed = delegate
        {
        };
        public Func<bool> ConfirmIdentity = () => true;
        readonly Dispatcher dispatcher;
        bool HasOlder;
        string olderId = "";
        int listSerial;
        public Session(int n, Dispatcher ui)
        {
            Index = n;
            dispatcher = ui;
        }

        public void Touch()
        {
            LastUse = DateTime.Now;
        }

        public void Fail(string reason)
        {
            Fault = reason;
            Changed();
        }

        public void Close(bool sleep = false)
        {
            var old = Rpc;
            Rpc = null;
            Ready = Attached = Running = Reading = Connecting = false;
            Approvals.Clear();
            TurnId = "";
            Activity = "";
            Asleep = sleep;
            Status = sleep ? "已休眠" : "已断开";
            if (old != null)
                old.Dispose();
            Changed();
        }

        public async Task Connect()
        {
            if (Busy || Ready)
                return;
            Touch();
            Connecting = true;
            Asleep = false;
            Status = "连接中";
            Fault = "";
            Changed();
            var rpc = Rpc = new Client(Path.Combine(Client.Profile, Index == 0 ? ".codex" : ".codex-second"), dispatcher);
            rpc.Event = m =>
            {
                if (rpc == Rpc)
                    Notify(m);
            };
            rpc.Ended = e =>
            {
                if (rpc != Rpc)
                    return;
                Close();
                Fail(e);
            };
            try
            {
                await rpc.Open();
                var a = await rpc.Call("account/read", new { refreshToken = false });
                if (Rpc != rpc)
                    return;
                var who = a.S("account", "email");
                if (who == "" || a.S("account", "type") != "chatgpt")
                    throw new Exception("未识别到 ChatGPT 登录。请先在对应的原版客户端登录，再重新连接。");
                if (Identity != "" && !string.Equals(Identity, who, StringComparison.OrdinalIgnoreCase))
                    throw new Exception("登录身份已改变，请退出工作台重新打开。");
                Identity = who;
                Plan = a.S("account", "planType");
                Ready = true;
                Status = "就绪";
                Connecting = false;
                Changed();
                var extra = Extras(rpc);
                var projects = await Task.Run(() => ProjectRoots(rpc.Home));
                if (Rpc != rpc)
                    return;
                Names.Clear();
                Names.AddRange(projects.Distinct());
                if (Scope != "" && KnownDirs.Count == 0)
                {
                    try
                    {
                        var all = await rpc.Call("thread/list", new { limit = 50, archived = false, currentAccountOnly = true, sortKey = "updated_at" });
                        if (Rpc != rpc)
                            return;
                        Remember(all);
                    }
                    catch
                    {
                        if (Rpc != rpc)
                            return;
                    }
                }

                await ListRecent();
                if (Rpc == rpc && ThreadId != "" && Lines.Count == 0 && !Busy && Draft == "")
                    await Load(History.FirstOrDefault(t => t.Id == ThreadId) ?? new Entry { Id = ThreadId, Name = Title, Dir = Folder });
                await extra;
            }
            catch (Exception e)
            {
                if (rpc == Rpc)
                {
                    Close();
                    Fail(e.Message);
                }
            }
        }

        async Task Extras(Client r)
        {
            try
            {
                var models = await r.Call("model/list", new { limit = 80, includeHidden = false }, 15000);
                if (Rpc != r)
                    return;
                Models = models.Items("data").Select(m => m.S("model")).Where(t => t != "").Distinct().ToList();
                if (!Models.Contains(Model))
                    Model = "";
                UpdatedList();
            }
            catch
            {
            }

            if (Rpc != r)
                return;
            try
            {
                var q = await r.Call("account/rateLimits/read", new { }, 14000);
                if (Rpc == r)
                    ReadQuota(q.At("rateLimits"));
            }
            catch
            {
            }
        }

        public async Task RefreshQuota()
        {
            var r = Rpc;
            if (!Ready)
                return;
            try
            {
                var v = await r.Call("account/rateLimits/read", new { }, 14000);
                if (r == Rpc)
                    ReadQuota(v.At("rateLimits"));
            }
            catch
            {
                if (r == Rpc)
                    Fail("暂时无法更新额度");
            }
        }

        void ReadQuota(object q)
        {
            var parts = new List<string>();
            foreach (var name in new[]
            {
                "primary",
                "secondary"
            }

            )
            {
                int used, window;
                if (!int.TryParse(q.S(name, "usedPercent"), out used) || !int.TryParse(q.S(name, "windowDurationMins"), out window))
                    continue;
                string period = window == 10080 ? "周" : window % 60 == 0 ? (window / 60) + "h" : window + "m";
                parts.Add(period + " 余 " + Math.Max(0, 100 - used) + "%");
            }

            Quota = string.Join("   ", parts);
            Changed();
        }

        void Remember(Obj result)
        {
            foreach (var item in result.Items("data"))
            {
                var path = Normal(item.S("cwd"));
                if (path != "" && !KnownDirs.Contains(path, StringComparer.OrdinalIgnoreCase))
                    KnownDirs.Add(path);
            }
        }

        public async Task ListRecent(bool more = false)
        {
            if (!Ready)
                return;
            int serial = ++listSerial;
            var r = Rpc;
            try
            {
                var args = Json.Map("limit", 50, "archived", false, "sortKey", "updated_at", "currentAccountOnly", true);
                if (more && HasOlder)
                    args.Add("cursor", olderId);
                if (Scope != "")
                    args.Add("cwd", Scope);
                var v = await r.Call("thread/list", args);
                if (r != Rpc || serial != listSerial)
                    return;
                Remember(v);
                if (!more)
                    History.Clear();
                foreach (var t in v.Items("data"))
                {
                    var name = t.S("name");
                    if (string.IsNullOrWhiteSpace(name))
                        name = t.S("preview");
                    name = name.Replace('\n', ' ').Replace('\r', ' ').Trim();
                    var id = t.S("id");
                    if (id == "" || History.Any(x => x.Id == id))
                        continue;
                    History.Add(new Entry { Id = id, Name = name == "" ? "未命名会话" : Json.Short(name, 100), Dir = t.S("cwd") });
                }

                olderId = v.S("nextCursor");
                HasOlder = olderId != "";
                UpdatedList();
            }
            catch (Exception e)
            {
                if (r == Rpc && serial == listSerial)
                    Fail("读取会话列表失败 · " + e.Message);
            }
        }

        public bool More
        {
            get
            {
                return HasOlder;
            }
        }

        public void Fresh(string folder)
        {
            if (Busy)
                return;
            ThreadId = TurnId = Activity = Fault = Draft = Diff = "";
            Title = "新会话";
            Folder = folder;
            Attached = false;
            Writable = false;
            Unseen = false;
            Lines.Clear();
            Touch();
            Reset();
            Changed();
        }

        public async Task Load(Entry e)
        {
            if (Busy || !Ready || string.IsNullOrEmpty(e.Id))
                return;
            var r = Rpc;
            Reading = true;
            Activity = "正在读取历史";
            Fault = "";
            Touch();
            Changed();
            try
            {
                var v = await r.Call("thread/read", new { threadId = e.Id, includeTurns = true });
                if (Rpc != r)
                    return;
                var thread = v.At("thread");
                if (thread.S("id") != e.Id)
                    throw new Exception("会话标识不符");
                var folder = thread.S("cwd");
                ThreadId = e.Id;
                Title = e.Name;
                Folder = folder;
                Attached = false;
                Writable = false;
                Draft = Diff = "";
                Unseen = false;
                Lines.Clear();
                foreach (var turn in thread.Items("turns"))
                {
                    foreach (var i in turn.Items("items"))
                    {
                        switch (i.S("type"))
                        {
                            case "userMessage":
                                Lines.Add(new Line("user", string.Join("\n", i.Items("content").Select(p => p.S("type") == "text" ? p.S("text") : "[附件]"))));
                                break;
                            case "agentMessage":
                                Lines.Add(new Line("agent", i.S("text"), i.S("id")));
                                break;
                        }
                    }
                }

                if (Lines.Count > 120)
                {
                    Lines.RemoveRange(0, Lines.Count - 120);
                    Lines.Insert(0, new Line("notice", "当前仅显示最近 120 条消息。"));
                }

                Reset();
            }
            catch (Exception err)
            {
                if (Rpc == r)
                    Fail("会话打开失败 · " + err.Message);
            }
            finally
            {
                if (Rpc == r)
                {
                    Reading = false;
                    Activity = "";
                    Touch();
                    Changed();
                }
            }
        }

        void Append(Line line)
        {
            Lines.Add(line);
            Message(line, false);
        }

        public async Task Send(string text)
        {
            if (Busy || string.IsNullOrWhiteSpace(text))
                return;
            if (!Ready)
            {
                Fail("请先连接当前账号。");
                return;
            }

            if (!ConfirmIdentity())
            {
                Fail("两个标签识别到相同的账号。请检查原版登录后重新打开。");
                return;
            }

            if (!Directory.Exists(Folder))
            {
                Fail("请先选择一个可用的本地项目文件夹。");
                return;
            }

            var r = Rpc;
            Touch();
            Running = true;
            Fault = "";
            Activity = "准备会话";
            Diff = "";
            Changed();
            try
            {
                // Fork externally-created conversations so that their original turns remain unchanged.
                var origin = ThreadId;
                var args = Json.Map("cwd", Folder, "sandbox", Writable ? "workspace-write" : "read-only", "approvalPolicy", "on-request", "approvalsReviewer", "user");
                if (Model != "")
                    args.Add("model", Model);
                if (!Attached)
                {
                    bool fork = ThreadId != "" && !Owned.Contains(ThreadId);
                    if (ThreadId != "")
                        args.Add("threadId", ThreadId);
                    string method = ThreadId == "" ? "thread/start" : fork ? "thread/fork" : "thread/resume";
                    var init = await r.Call(method, args, 60000);
                    if (r != Rpc)
                        return;
                    var id = init.S("thread", "id");
                    if (id == "" || (fork && id == ThreadId) || (method == "thread/resume" && id != ThreadId) || !Client.SameDir(init.S("cwd"), Folder))
                        throw new Exception("服务返回的项目或会话与选择不一致，已取消发送。");
                    var sandbox = init.S("sandbox", "type");
                    if (sandbox != (Writable ? "workspaceWrite" : "readOnly") || init.S("approvalsReviewer") != "user" || init.S("approvalPolicy") != "on-request")
                        throw new Exception("当前客户端未确认所选权限，请检查 Codex 策略。未发送消息。");
                    ThreadId = id;
                    Owned.Add(id);
                    Attached = true;
                    if (origin == "")
                        Title = Json.Short(text.Trim().Replace('\n', ' '), 55);
                    if (fork)
                        Title = "副本 · " + Title;
                }

                var sendArgs = Json.Map("threadId", ThreadId, "input", new[] { new { type = "text", text = text } });
                if (Model != "")
                    sendArgs.Add("model", Model);
                Activity = "正在发送";
                Changed();
                var response = await r.Call("turn/start", sendArgs, 60000);
                if (r != Rpc)
                    return;
                if (response.S("turn", "id") == "")
                    throw new Exception("未收到运行标识，刷新历史后再试。");
                if (Running)
                {
                    TurnId = response.S("turn", "id");
                    Activity = "正在思考";
                }

                Draft = "";
                Append(new Line("user", text));
                Changed();
            }
            catch (Exception ex)
            {
                if (r == Rpc)
                {
                    Running = false;
                    Activity = "";
                    TurnId = "";
                    Attached = false;
                    Fail(ex.Message);
                }
            }
        }

        public HashSet<string> Owned = new HashSet<string>();
        public async Task Stop()
        {
            if (!Running || TurnId == "" || !Ready)
                return;
            var r = Rpc;
            Activity = "正在停止";
            Changed();
            try
            {
                await r.Call("turn/interrupt", new { threadId = ThreadId, turnId = TurnId }, 10000);
            }
            catch (Exception e)
            {
                if (Rpc == r && Running)
                    Fail(e.Message);
            }
        }

        public void Decide(Obj req, bool allow)
        {
            if (!Approvals.Remove(req) || Rpc == null)
                return;
            Rpc.Reply(req["id"], new { decision = allow ? "accept" : "decline" });
            Changed();
        }

        void Notify(Obj m)
        {
            var name = m.S("method");
            var p = m.At("params");
            if (m.ContainsKey("id"))
            {
                if (name == "item/commandExecution/requestApproval" || name == "item/fileChange/requestApproval")
                {
                    if (Running && p.S("threadId") == ThreadId && Writable)
                    {
                        Approvals.Add(m);
                        Changed();
                    }
                    else
                    {
                        Rpc.Reply(m["id"], new { decision = "decline" });
                        if (Running)
                            Fail("已拒绝额外权限请求。需要改动时可在下一轮选择项目可写。");
                    }
                }
                else if (name == "item/permissions/requestApproval")
                    Rpc.Reply(m["id"], new { permissions = new { }, scope = "turn" });
                else
                {
                    Rpc.Reply(m["id"], null);
                    if (Running)
                        Fail("当前版本未支持此请求，未授予权限。");
                }

                return;
            }

            if (name == "account/rateLimits/updated")
            {
                ReadQuota(p.At("rateLimits"));
                return;
            }

            if (name == "account/updated" && Ready && !Running)
            {
                Close();
                Fail("账号状态已变化，请重新连接。");
                return;
            }

            if (!Running || ThreadId == "" || p.S("threadId") != ThreadId)
                return;
            var turn = p.S("turnId");
            if (turn == "")
                turn = p.S("turn", "id");
            if (TurnId != "" && turn != "" && turn != TurnId)
                return;
            switch (name)
            {
                case "turn/started":
                    TurnId = turn;
                    break;
                case "turn/diff/updated":
                    Diff = p.S("diff");
                    break;
                case "item/started":
                    switch (p.S("item", "type"))
                    {
                        case "commandExecution":
                            Activity = "执行 · " + Json.Short(p.S("item", "command"), 72);
                            break;
                        case "fileChange":
                            Activity = "正在修改项目文件";
                            break;
                        case "mcpToolCall":
                            Activity = "调用 · " + p.S("item", "tool");
                            break;
                        case "agentMessage":
                            Activity = "正在回复";
                            break;
                        default:
                            Activity = "正在处理";
                            break;
                    }

                    break;
                case "item/agentMessage/delta":
                    var deltaId = p.S("itemId");
                    var last = Lines.LastOrDefault();
                    if (last == null || last.Kind != "agent" || last.Id != deltaId)
                        Append(new Line("agent", p.S("delta"), deltaId));
                    else
                    {
                        last.Text += p.S("delta");
                        Message(last, true);
                    }

                    return;
                case "item/completed":
                    var item = p.At("item");
                    if (item.S("type") == "agentMessage")
                    {
                        var id = item.S("id");
                        var line = Lines.LastOrDefault(l => l.Kind == "agent" && l.Id == id);
                        if (line == null)
                            Append(new Line("agent", item.S("text"), id));
                        else if (item.S("text") != "")
                        {
                            line.Text = item.S("text");
                            Message(line, true);
                        }
                    }

                    break;
                case "turn/completed":
                    string status = p.S("turn", "status");
                    Running = false;
                    TurnId = "";
                    Activity = "";
                    Approvals.Clear();
                    Touch();
                    if (status == "failed")
                        Fail("执行失败 · " + Json.Short(p.S("turn", "error", "message"), 450));
                    if (status == "interrupted")
                        Append(new Line("notice", "已停止本次任务"));
                    Completed();
                    var refresh = ListRecent();
                    break;
                default:
                    return;
            }

            Changed();
        }
    }
}
