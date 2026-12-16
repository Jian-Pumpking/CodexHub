using System;
using System.Text;
using System.IO;
using System.Linq;
using System.Diagnostics;
using System.Collections.Generic;
using System.Threading.Tasks;
using System.Windows.Threading;
using System.Web.Script.Serialization;
using Obj = System.Collections.Generic.Dictionary<string, object>;

namespace HubNext
{
    static class Json
    {
        public static JavaScriptSerializer Codec()
        {
            return new JavaScriptSerializer
            {
                MaxJsonLength = 64 * 1024 * 1024,
                RecursionLimit = 180
            };
        }

        public static object At(this object root, params string[] path)
        {
            foreach (var k in path)
            {
                var d = root as Obj;
                if (d == null || !d.TryGetValue(k, out root))
                    return null;
            }

            return root;
        }

        public static string S(this object v, params string[] path)
        {
            return Convert.ToString(v.At(path));
        }

        public static Obj[] Items(this object v, params string[] path)
        {
            return (v.At(path) as System.Collections.IEnumerable ?? new object[0]).OfType<Obj>().ToArray();
        }

        public static Obj Map(params object[] a)
        {
            var m = new Obj();
            for (int i = 0; i < a.Length; i += 2)
                m[(string)a[i]] = a[i + 1];
            return m;
        }

        public static string Short(string value, int max)
        {
            return value.Length > max ? value.Substring(0, max) + "…" : value;
        }
    }

    sealed class Client : IDisposable
    {
        readonly Dispatcher ui;
        readonly Dictionary<int, TaskCompletionSource<Obj>> calls = new Dictionary<int, TaskCompletionSource<Obj>>();
        Process child;
        StreamWriter input;
        bool closed;
        int counter;
        public Action<Obj> Event;
        public Action<string> Ended;
        public readonly string Home;
        public Client(string home, Dispatcher dispatcher)
        {
            Home = home;
            ui = dispatcher;
        }

        public static string Local = Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);
        public static string Profile = Environment.GetFolderPath(Environment.SpecialFolder.UserProfile);
        static string Locate()
        {
            var root = Path.Combine(Local, @"OpenAI\Codex\bin");
            if (Directory.Exists(root))
            {
                var file = Directory.GetDirectories(root).Select(d => Path.Combine(d, "codex.exe")).Where(File.Exists).OrderByDescending(File.GetLastWriteTimeUtc).FirstOrDefault();
                if (file != null)
                    return file;
            }

            foreach (string d in (Environment.GetEnvironmentVariable("PATH") ?? "").Split(';'))
            {
                if (!Path.IsPathRooted(d))
                    continue;
                var file = Path.Combine(d, "codex.exe");
                if (File.Exists(file))
                    return file;
            }

            throw new FileNotFoundException("未找到 codex.exe，请先安装 Codex。");
        }

        public async Task Open()
        {
            if (!Directory.Exists(Home))
                throw new Exception("找不到此账号的配置目录。请先通过原版登录。");
            var info = new ProcessStartInfo(Locate(), "app-server --listen stdio://")
            {
                WorkingDirectory = Profile,
                UseShellExecute = false,
                CreateNoWindow = true,
                RedirectStandardInput = true,
                RedirectStandardOutput = true,
                RedirectStandardError = true,
                StandardOutputEncoding = new UTF8Encoding(false),
                StandardErrorEncoding = new UTF8Encoding(false)
            };
            info.EnvironmentVariables["CODEX_HOME"] = Home;
            foreach (var k in new[]
            {
                "CODEX_THREAD_ID",
                "CODEX_ELECTRON_USER_DATA_PATH",
                "CODEX_SESSION_ID",
                "OPENAI_API_KEY",
                "CODEX_API_KEY",
                "OPENAI_BASE_URL",
                "CODEX_INTERNAL_ORIGINATOR_OVERRIDE"
            }

            )
                info.EnvironmentVariables.Remove(k);
            child = Process.Start(info);
            input = new StreamWriter(child.StandardInput.BaseStream, new UTF8Encoding(false))
            {
                AutoFlush = true,
                NewLine = "\n"
            };
            child.ErrorDataReceived += (s, e) =>
            {
            };
            child.BeginErrorReadLine();
            var output = child.StandardOutput;
            Task reader = Task.Run(() => ReadLoop(output));
            var r = await Call("initialize", new { clientInfo = new { name = "codex_hub_next", title = "Codex Hub Next", version = "2.0.3" } }, 25000);
            if (!SameDir(r.S("codexHome"), Home))
                throw new Exception("账号目录与预期不符，已停止连接。");
            Write(new { method = "initialized", @params = new { } });
        }

        public static bool SameDir(string x, string y)
        {
            if (string.IsNullOrWhiteSpace(x) || string.IsNullOrWhiteSpace(y))
                return false;
            try
            {
                return string.Equals(Path.GetFullPath(x.Replace(@"\\?\", "")).TrimEnd('\\'), Path.GetFullPath(y.Replace(@"\\?\", "")).TrimEnd('\\'), StringComparison.OrdinalIgnoreCase);
            }
            catch
            {
                return false;
            }
        }

        void ReadLoop(StreamReader stream)
        {
            var decoder = Json.Codec();
            string reason = "服务已断开，请重新连接。";
            try
            {
                string line;
                while ((line = stream.ReadLine()) != null)
                {
                    if (!line.StartsWith("{"))
                        continue;
                    var msg = decoder.Deserialize<Obj>(line);
                    ui.BeginInvoke(DispatcherPriority.Background, new Action(() => Receive(msg)));
                }
            }
            catch
            {
                reason = "读取服务消息失败，请重新连接。";
            }

            if (!ui.HasShutdownStarted)
                ui.BeginInvoke(DispatcherPriority.Background, new Action(() =>
                {
                    if (closed)
                        return;
                    Dispose();
                    if (Ended != null)
                        Ended(reason);
                }));
        }

        void Receive(Obj msg)
        {
            if (closed)
                return;
            if (msg.ContainsKey("method"))
            {
                if (Event != null)
                    Event(msg);
                return;
            }

            int n;
            TaskCompletionSource<Obj> job;
            if (!int.TryParse(msg.S("id"), out n) || !calls.TryGetValue(n, out job))
                return;
            calls.Remove(n);
            if (msg.At("error") != null)
                job.TrySetException(new Exception(Json.Short(msg.S("error", "message"), 400)));
            else
                job.TrySetResult(msg.At("result") as Obj ?? new Obj());
        }

        void Write(object value)
        {
            if (closed || input == null)
                throw new Exception("尚未连接服务");
            input.WriteLine(Json.Codec().Serialize(value));
        }

        public void Reply(object id, object answer)
        {
            try
            {
                if (answer == null)
                    Write(new { id, error = new { code = -32601, message = "Unsupported request in Codex Hub Next" } });
                else
                    Write(new { id, result = answer });
            }
            catch (IOException)
            {
            }
        }

        public async Task<Obj> Call(string method, object args, int ms = 35000)
        {
            var id = ++counter;
            var job = new TaskCompletionSource<Obj>(TaskCreationOptions.RunContinuationsAsynchronously);
            calls.Add(id, job);
            try
            {
                Write(new { id, method, @params = args });
                if (await Task.WhenAny(job.Task, Task.Delay(ms)) != job.Task)
                    throw new TimeoutException(method + " 超时。请刷新会话核对结果，避免重复发送。");
                return await job.Task;
            }
            finally
            {
                calls.Remove(id);
            }
        }

        public void Dispose()
        {
            if (closed)
                return;
            closed = true;
            var pending = calls.Values.ToArray();
            calls.Clear();
            foreach (var p in pending)
                p.TrySetException(new Exception("连接已关闭"));
            var proc = child;
            var writer = input;
            if (proc != null)
                Task.Run(() =>
                {
                    try
                    {
                        if (writer != null)
                            writer.Close();
                        if (!proc.WaitForExit(5000))
                            proc.Kill();
                    }
                    catch
                    {
                    }
                    finally
                    {
                        proc.Dispose();
                    }
                });
        }
    }
}
