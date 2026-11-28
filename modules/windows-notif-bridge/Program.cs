using System.Text.Json;
using System.Windows.Forms;
using Windows.UI.Notifications;
using Windows.UI.Notifications.Management;

internal static class Program
{
    [STAThread]
    private static void Main()
    {
        if (!OperatingSystem.IsWindowsVersionAtLeast(10, 0, 17763))
        {
            Console.Error.WriteLine("UserNotificationListener requires Windows 10 build 17763 or later.");
            Environment.ExitCode = 2;
            return;
        }

        Console.OutputEncoding = new System.Text.UTF8Encoding(false);
        Console.SetOut(new StreamWriter(Console.OpenStandardOutput(), new System.Text.UTF8Encoding(false)) { AutoFlush = true });
        Application.EnableVisualStyles();
        Application.SetCompatibleTextRenderingDefault(false);

        try
        {
            using var window = new BridgeWindow();
            Application.Run(window);
        }
        catch (Exception exception)
        {
            Console.Error.WriteLine($"NotifBridge fatal: {exception.GetType().Name}: {exception.Message}");
            Environment.ExitCode = 1;
        }
    }
}

internal sealed class BridgeWindow : Form
{
    private readonly UserNotificationListener _listener = UserNotificationListener.Current;
    private readonly Dictionary<uint, NotificationDto> _known = new();
    private readonly System.Windows.Forms.Timer _poll = new() { Interval = 3000 };
    private readonly CancellationTokenSource _lifetime = new();
    private Task? _inputTask;
    private bool _ready;

    public BridgeWindow()
    {
        ShowInTaskbar = false;
        FormBorderStyle = FormBorderStyle.FixedToolWindow;
        WindowState = FormWindowState.Minimized;
        Opacity = 0;
        Shown += OnShown;
        _poll.Tick += async (_, _) => await PollAsync();
        _inputTask = Task.Run(ReadCommandsAsync);
    }

    private async void OnShown(object? sender, EventArgs args)
    {
        try
        {
            var access = await _listener.RequestAccessAsync();
            if (access != UserNotificationListenerAccessStatus.Allowed)
                throw new InvalidOperationException($"Notification access is {access}.");

            await EmitSnapshotAsync();
            _ready = true;
            try
            {
                // 未打包的桌面进程上该事件可能不受支持；失败时仅依赖 3s poll 兜底。
                _listener.NotificationChanged += OnNotificationChanged;
            }
            catch (Exception exception)
            {
                Console.Error.WriteLine($"NotifBridge NotificationChanged unavailable, poll only: 0x{exception.HResult:X8} {exception.GetType().Name}: {exception.Message}");
            }
            _poll.Start();
        }
        catch (Exception exception)
        {
            Console.Error.WriteLine($"NotifBridge access/init failed: {exception.GetType().Name}: {exception.Message}");
            Environment.ExitCode = 1;
            Close();
        }
    }

    private void OnNotificationChanged(UserNotificationListener sender, UserNotificationChangedEventArgs args)
    {
        if (!_ready) return;
        try
        {
            if (args.ChangeKind == UserNotificationChangedKind.Removed)
            {
                Forget(args.UserNotificationId);
                return;
            }
            var notification = _listener.GetNotification(args.UserNotificationId);
            if (notification is null) Forget(args.UserNotificationId);
            else Remember(notification);
        }
        catch (Exception exception)
        {
            Console.Error.WriteLine($"NotifBridge change read failed: {exception.GetType().Name}");
        }
    }

    private async Task EmitSnapshotAsync()
    {
        var notifications = await _listener.GetNotificationsAsync(NotificationKinds.Toast);
        _known.Clear();
        foreach (var notification in notifications) _known[notification.Id] = Convert(notification);
        Emit(new { kind = "snapshot", items = _known.Values.ToArray() });
    }

    private async Task PollAsync()
    {
        try
        {
            var notifications = await _listener.GetNotificationsAsync(NotificationKinds.Toast);
            var current = new Dictionary<uint, NotificationDto>();
            foreach (var notification in notifications) current[notification.Id] = Convert(notification);
            foreach (var pair in current)
            {
                if (!_known.ContainsKey(pair.Key)) Emit(new { kind = "added", pair.Value.id, appId = pair.Value.appId, appName = pair.Value.appName, texts = pair.Value.texts, ts = pair.Value.ts });
                _known[pair.Key] = pair.Value;
            }
            foreach (var id in _known.Keys.Except(current.Keys).ToArray())
            {
                var previous = _known[id];
                _known.Remove(id);
                Emit(new { kind = "removed", id, appId = previous.appId, appName = previous.appName, ts = DateTimeOffset.Now });
            }
        }
        catch (Exception exception)
        {
            Console.Error.WriteLine($"NotifBridge poll failed: {exception.GetType().Name}");
        }
    }

    private void Remember(UserNotification notification)
    {
        var dto = Convert(notification);
        var added = !_known.ContainsKey(notification.Id);
        _known[notification.Id] = dto;
        if (added) Emit(new { kind = "added", id = dto.id, appId = dto.appId, appName = dto.appName, texts = dto.texts, ts = dto.ts });
    }

    /// <summary>从已知集合移除通知并输出 removed；未知 id 不输出（与 poll 去重）。</summary>
    /// <param name="id">UserNotification.Id</param>
    private void Forget(uint id)
    {
        if (_known.Remove(id, out var removed)) Emit(new { kind = "removed", id, appId = removed.appId, appName = removed.appName, ts = DateTimeOffset.Now });
    }

    private static NotificationDto Convert(UserNotification notification)
    {
        var binding = notification.Notification.Visual.GetBinding(KnownNotificationBindings.ToastGeneric);
        var texts = binding?.GetTextElements()
            .Select(element => element.Text?.Trim())
            .Where(value => !string.IsNullOrWhiteSpace(value))
            .Cast<string>()
            .Take(16)
            .ToArray() ?? Array.Empty<string>();
        var app = notification.AppInfo;
        return new NotificationDto(notification.Id, app.AppUserModelId ?? string.Empty, app.DisplayInfo.DisplayName ?? string.Empty, texts, DateTimeOffset.Now);
    }

    private async Task ReadCommandsAsync()
    {
        try
        {
            while (!_lifetime.IsCancellationRequested)
            {
                var line = await Console.In.ReadLineAsync(_lifetime.Token);
                if (line is null) break;
                try
                {
                    using var document = JsonDocument.Parse(line);
                    if (document.RootElement.TryGetProperty("cmd", out var command) && command.ValueKind == JsonValueKind.String && command.GetString() == "exit")
                    {
                        BeginInvoke(Close);
                        return;
                    }
                }
                catch (JsonException) { Console.Error.WriteLine("NotifBridge ignored invalid command JSON."); }
            }
        }
        catch (OperationCanceledException) { }
        catch (InvalidOperationException) { }
        catch (IOException) { }
    }

    private static void Emit<T>(T value) => Console.Out.WriteLine(JsonSerializer.Serialize(value));

    protected override void Dispose(bool disposing)
    {
        if (disposing)
        {
            _ready = false;
            _lifetime.Cancel();
            try { _listener.NotificationChanged -= OnNotificationChanged; } catch (Exception) { /* 事件不受支持时注册也未成功 */ }
            _poll.Stop();
            _poll.Dispose();
        }
        base.Dispose(disposing);
    }

    private sealed record NotificationDto(uint id, string appId, string appName, string[] texts, DateTimeOffset ts);
}
