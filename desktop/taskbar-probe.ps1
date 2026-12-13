# Read Explorer geometry; keep the owned widget above overlapping windows in both modes.
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes, WindowsBase
$native = $false
try {
    Add-Type -TypeDefinition ([IO.File]::ReadAllText($env:OVERTONE_TASKBAR_GUARD))
    $native = $true
} catch { }
$handleValue = 0L
$widget = [IntPtr]::Zero
if ([long]::TryParse($env:OVERTONE_TASKBAR_WIDGET, [ref]$handleValue)) { $widget = [IntPtr]::new($handleValue) }
$ownerProcessId = [uint32]0
$validOwner = [uint32]::TryParse($env:OVERTONE_TASKBAR_OWNER_PID, [ref]$ownerProcessId)
if ($native -and $widget -ne [IntPtr]::Zero -and $validOwner -and $ownerProcessId -gt 0) {
    [OvertoneTaskbar]::Start($widget, $ownerProcessId)
}
$ae = [System.Windows.Automation.AutomationElement]
$scope = [System.Windows.Automation.TreeScope]
$rootCondition = [System.Windows.Automation.PropertyCondition]::new($ae::ClassNameProperty, 'Shell_TrayWnd')
$cache = [System.Windows.Automation.CacheRequest]::new()
$cache.TreeScope = $scope::Element
foreach ($property in @($ae::BoundingRectangleProperty, $ae::ClassNameProperty, $ae::AutomationIdProperty,
    $ae::ControlTypeProperty, $ae::IsOffscreenProperty)) { $cache.Add($property) }

function Rect($r) {
    if ($r.IsEmpty -or $r.Width -lt 1 -or $r.Height -lt 1) { return $null }
    return @{ x = $r.X; y = $r.Y; width = $r.Width; height = $r.Height }
}

function Read-Taskbar {
    $handle = [IntPtr]::Zero
    $bar = $null
    if ($native) {
        $handle = [OvertoneTaskbar]::FindWindow('Shell_TrayWnd', $null)
        if ($handle -ne [IntPtr]::Zero) {
            try { $bar = $ae::FromHandle($handle) } catch { }
        }
    }
    if (!$bar) { $bar = $ae::RootElement.FindFirst($scope::Children, $rootCondition) }
    if (!$bar) { return $null }
    $info = $bar.Current
    $area = Rect $info.BoundingRectangle
    if (!$area -or $info.IsOffscreen) { return $null }
    $cache.Push()
    try { $elements = $bar.FindAll($scope::Descendants, [System.Windows.Automation.Automation]::ControlViewCondition) }
    finally { $cache.Pop() }
    if (!$elements -or $elements.Count -gt 750) { return $null }
    $occupied = @()
    $start = $null
    $tray = $null
    if ($native -and $handle -ne [IntPtr]::Zero) {
        $trayHandle = [OvertoneTaskbar]::FindWindowEx($handle, [IntPtr]::Zero, 'TrayNotifyWnd', $null)
        if ($trayHandle -ne [IntPtr]::Zero) {
            try {
                $nativeTray = $ae::FromHandle($trayHandle).Current
                if (!$nativeTray.IsOffscreen) { $tray = Rect $nativeTray.BoundingRectangle }
            } catch { }
        }
    }
    foreach ($element in $elements) {
        $item = $element.Cached
        if ($item.IsOffscreen) { continue }
        $class = $item.ClassName
        $id = $item.AutomationId
        $type = $item.ControlType.Id
        $isStart = $id -in @('StartButton', 'Start') -or $class -in @('Start', 'StartButton')
        $isTray = $class -match '^(TrayNotifyWnd$|TrayClockWClass$|SystemTray[. -])' -or
            $id -in @('SystemTrayFrame', 'NotifyItemIcon', 'ClockButton', 'ControlCenterButton', 'NotificationCenterButton')
        $rect = Rect $item.BoundingRectangle
        # Layout wrappers can span the whole row. Mark visible controls, not their group.
        $interactive = $type -in @(50000,50002,50003,50004,50005,50007,50011,50013,50020,50031) -or
            ($type -in @(50025,50033) -and ($class -match 'Button|Search|Widget'))
        if (!$rect) { continue }
        if ($rect.x -ge ($area.x + $area.width) -or ($rect.x + $rect.width) -le $area.x -or
            $rect.y -ge ($area.y + $area.height) -or ($rect.y + $rect.height) -le $area.y) { continue }
        if ($isStart -and (!$start -or $rect.width -gt $start.width)) { $start = $rect }
        $trayItem = $isTray -and $rect.x -ge ($area.x + $area.width / 2)
        if ($trayItem -and (!$tray -or $rect.x -lt $tray.x)) { $tray = $rect }
        if ($isStart -or $trayItem -or $interactive) { $occupied += $rect }
    }
    if (!$start -or !$tray) { return $null }
    return @{ bar = $area; start = $start; tray = $tray; occupied = @($occupied) }
}

while ($null -ne ($request = [Console]::ReadLine())) {
    if ($request -ne 'sample') { continue }
    try { $snapshot = Read-Taskbar } catch { $snapshot = $null }
    if ($null -eq $snapshot) { $snapshot = @{} }
    # A failed geometry sample does not mean we lost the window guard.
    $snapshot.nativeGuard = $native -and [OvertoneTaskbar]::Running
    $snapshot.covered = $native -and !$snapshot.nativeGuard -and [OvertoneTaskbar]::Covered()
    [Console]::WriteLine((ConvertTo-Json -InputObject $snapshot -Depth 5 -Compress))
}
