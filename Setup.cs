using System;
using System.IO;
using System.Windows.Forms;
using System.Reflection;
using System.Diagnostics;

[assembly: AssemblyVersion("1.0.0.0")]
[assembly: AssemblyProduct("Codex Hub Setup")]
static class Setup
{
    const string Title = "Codex Hub 1.0.0";
    static void Extract(string folder)
    {
        Directory.CreateDirectory(folder);
        foreach (var name in new[] {"Hub.ico", "使用说明.txt", "CodexHub.exe"})
        {
            var dest = Path.Combine(folder, name);
            var temp = Path.Combine(folder, Path.GetRandomFileName());
            using (var payload = Assembly.GetExecutingAssembly().GetManifestResourceStream(name))
            {
                if (payload == null) throw new InvalidDataException(name);
                try
                {
                    using (var output = new FileStream(temp, FileMode.CreateNew, FileAccess.Write))
                        payload.CopyTo(output);
                    if (File.Exists(dest)) File.Replace(temp, dest, null);
                    else File.Move(temp, dest);
                }
                finally { if (File.Exists(temp)) File.Delete(temp); }
            }
        }
    }

    static bool Shortcut(string path, string folder)
    {
        if (File.Exists(path)) return false;
        dynamic shell = Activator.CreateInstance(Type.GetTypeFromProgID("WScript.Shell"));
        dynamic link = shell.CreateShortcut(path);
        link.TargetPath = Path.Combine(folder, "CodexHub.exe");
        link.WorkingDirectory = folder;
        link.IconLocation = Path.Combine(folder, "Hub.ico") + ",0";
        link.Description = "Codex Hub · 双账号工作台";
        link.Save();
        return true;
    }

    [STAThread]
    static int Main(string[] args)
    {
        Application.EnableVisualStyles();
        bool test = args.Length == 1 && args[0] == "--test-extract";
        try
        {
            if (test)
            {
                string dir = Path.Combine(AppDomain.CurrentDomain.BaseDirectory, "test-" + Guid.NewGuid().ToString("N"));
                Extract(dir);
                Shortcut(Path.Combine(dir, "Codex Hub.lnk"), dir);
                return 0;
            }
            if (args.Length != 0) return 2;
            string dest = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
                                       "Programs", "CodexHub");
            string app = Path.Combine(dest, "CodexHub.exe");
            string question = "将为当前用户安装 Codex Hub 并创建桌面快捷方式。\n\n" + dest +
                "\n\n请先退出旧版工作台。继续将更新此目录中的同名程序、图标和说明文件。不会安装官方客户端。";
            if (MessageBox.Show(question, Title, MessageBoxButtons.OKCancel, MessageBoxIcon.Information) != DialogResult.OK) return 0;
            Extract(dest);
            string desktop = Environment.GetFolderPath(Environment.SpecialFolder.DesktopDirectory);
            bool added = Shortcut(Path.Combine(desktop, "Codex Hub.lnk"), dest);
            string done = added ? "桌面快捷方式已创建。" : "已保留桌面同名快捷方式。新版位置为\n" + app;
            if (MessageBox.Show("安装完成。" + done + "\n\n现在打开工作台吗？", Title, MessageBoxButtons.YesNo) == DialogResult.Yes)
                Process.Start(new ProcessStartInfo(app) { WorkingDirectory = dest });
            return 0;
        }
        catch (Exception ex)
        {
            if (!test) MessageBox.Show(ex.Message, Title, MessageBoxButtons.OK, MessageBoxIcon.Error);
            return 1;
        }
    }
}
