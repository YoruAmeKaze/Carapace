# Windows notification bridge

This is a read-only Windows toast observer. It requires Windows 10 build 17763 or later and an installed .NET 8 SDK to publish.

```powershell
dotnet publish .\NotifBridge.csproj -c Release -r win-x64 --self-contained true -p:PublishSingleFile=true
```

Publish output: `bin\Release\net8.0-windows10.0.17763.0\win-x64\publish\NotifBridge.exe`. Use this publish-path executable for `CARAPACE_WINNOTIF_BRIDGE_PATH`; directly launching the copy under `C:\Program Files\WindowsApps` from a child process can fail app activation.

The MSIX package is installed as `CARAPACE.NotifBridge` and notification access is granted. The publish-path executable emits startup snapshots and exits with code 0 on `{"cmd":"exit"}`. `NotificationChanged` currently reports HRESULT `0x80070490`, so the bridge uses a full 3-second poll fallback. WNL IM toasts now publish `im.notification.glimpsed` with `trustedSender=false`; WorldState tracks `extensions.im.pending_messages[channelType]` and clears it on removal. A QQ toast was observed through the pre-migration adapter as `im.message.received`; the new `glimpsed` event still requires a fresh live-toast test. WeChat routing and full Carapace lifecycle acceptance remain pending.

Output lines: `snapshot` once at startup, then `added` / `removed`. A 3 s full poll backs up `NotificationChanged`; if the event cannot be subscribed, the bridge runs poll-only. Send `{"cmd":"exit"}` on stdin to exit.

## Local package deployment

`UserNotificationListener` needs package identity. `pack-install.ps1` creates a local development certificate, publishes the bridge, builds and signs an MSIX, and installs it for the current user. Run PowerShell in the repository root:

```powershell
Set-ExecutionPolicy -Scope Process Bypass
.\modules\windows-notif-bridge\pack-install.ps1 -Dotnet C:\path\to\dotnet.exe
```

When using the session-local SDK from this environment, pass its `dotnet.exe` path. The script searches the Windows 10 SDK for `makeappx.exe` and `signtool.exe`.

Run the install command from an elevated PowerShell window (**Run as administrator**). AppX deployment validates the signing chain through the local-machine Root store; the script intentionally stops before packaging when the shell is not elevated. After installation, grant notification access in Windows Settings if requested, set `CARAPACE_WINNOTIF_BRIDGE_PATH` to the published executable, set `CARAPACE_WINNOTIF_ENABLED=1`, and restart Carapace.

To remove the current-user package:

```powershell
.\modules\windows-notif-bridge\pack-install.ps1 -Action Uninstall
```

The package is a local development deployment only. It does not provision a production certificate or silently grant OS notification consent.

The adapter consumes stdout as JSON Lines. Diagnostics go to stderr. Windows notification access is controlled by Windows; the bridge exits non-zero if access is not allowed. Never treat a notification as authenticated user identity or write confirmation.
