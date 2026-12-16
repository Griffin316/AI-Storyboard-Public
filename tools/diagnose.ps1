# AI Storyboard diagnostics for Windows.
# Checks what the plugin and an NDI stream out of Premiere depend on, and writes a report.
# It only reads: nothing on this computer is changed, and nothing is sent anywhere.
# Written for Windows PowerShell 5.1 (the one every Windows has); plain ASCII on purpose.

$ErrorActionPreference = "Continue"
$report = New-Object System.Collections.Generic.List[string]
$summary = New-Object System.Collections.Generic.List[string]

function Say([string]$text) { $report.Add($text) }
function Head([string]$text) { $report.Add(""); $report.Add("=== " + $text + " ===") }
function Verdict([string]$level, [string]$text) { $summary.Add("[" + $level + "] " + $text) }
function Check([string]$name, [scriptblock]$body) {
    try { & $body } catch { Say ("  (could not check " + $name + ": " + $_.Exception.Message + ")") }
}
function Test-Port([string]$ip, [int]$port) {
    $client = New-Object System.Net.Sockets.TcpClient
    try {
        $pending = $client.BeginConnect($ip, $port, $null, $null)
        $done = $pending.AsyncWaitHandle.WaitOne(700)
        if ($done -and $client.Connected) { $client.EndConnect($pending); return $true }
        return $false
    } catch { return $false } finally { $client.Close() }
}
function Process-Name([int]$id) {
    $p = Get-Process -Id $id -ErrorAction SilentlyContinue
    if ($p) { return $p.ProcessName }
    return "process " + $id
}

Write-Host "Checking... this takes up to a minute." -ForegroundColor Cyan

# ---------------------------------------------------------------- this computer
$lanAddresses = @()
$tailAddresses = @()
$category = ""
$inRdp = $false

Check "the computer" {
    Head "This computer"
    $os = Get-CimInstance Win32_OperatingSystem
    Say ("  Name:     " + $env:COMPUTERNAME)
    Say ("  Windows:  " + $os.Caption + " (build " + $os.BuildNumber + ")")
    Say ("  Session:  " + $env:SESSIONNAME)
    if ($env:SESSIONNAME -like "RDP*") {
        $script:inRdp = $true
        Verdict "INFO" "This was run inside a Remote Desktop session. If the phone's RDP app is closed or pushed to the background, Windows detaches the screen and Premiere may stop sending video."
    }
}

# ---------------------------------------------------------------- network
Check "the network" {
    Head "Network addresses"
    $real = Get-NetIPConfiguration | Where-Object { $_.IPv4DefaultGateway -ne $null -and $_.NetAdapter.Status -eq "Up" }
    foreach ($cfg in $real) {
        foreach ($ip in $cfg.IPv4Address) { $script:lanAddresses += $ip.IPAddress }
    }
    $all = Get-NetIPAddress -AddressFamily IPv4 | Where-Object { $_.IPAddress -ne "127.0.0.1" -and $_.IPAddress -notlike "169.254.*" }
    foreach ($a in $all) {
        $kind = "other (virtual adapter?)"
        if ($a.IPAddress -match '^100\.(6[4-9]|[7-9][0-9]|1[01][0-9]|12[0-7])\.') { $kind = "Tailscale"; $script:tailAddresses += $a.IPAddress }
        elseif ($script:lanAddresses -contains $a.IPAddress) { $kind = "LOCAL NETWORK" }
        Say ("  " + $a.IPAddress.PadRight(16) + " " + $kind.PadRight(26) + " adapter: " + $a.InterfaceAlias)
    }
    if ($script:lanAddresses.Count -eq 0) {
        Verdict "FAIL" "No local network address found. Is the PC connected to the router (Wi-Fi or cable)?"
    } else {
        Verdict "INFO" ("This PC's local address is " + ($script:lanAddresses -join ", ") + ". Use it in the phone's RDP app (and in the NDI app if it takes an address) while you are at home.")
    }
    Say ""
    foreach ($p in Get-NetConnectionProfile) {
        Say ("  Network '" + $p.Name + "' on " + $p.InterfaceAlias + " is set to: " + $p.NetworkCategory)
        if ($script:lanAddresses.Count -gt 0 -and $p.IPv4Connectivity -ne "Disconnected" -and $p.InterfaceAlias -notlike "*Tailscale*") { $script:category = [string]$p.NetworkCategory }
    }
    if ($script:category -eq "Public") {
        Verdict "WARN" "The home network is set to PUBLIC in Windows. Programs are then usually blocked from being reached by other devices. Settings > Network & Internet > (your network) > set it to Private."
    }
}

# ---------------------------------------------------------------- Tailscale
Check "Tailscale" {
    Head "Tailscale"
    $exe = Join-Path $env:ProgramFiles "Tailscale\tailscale.exe"
    $svc = Get-Service -Name "Tailscale" -ErrorAction SilentlyContinue
    if (-not $svc) { Say "  Not installed."; return }
    Say ("  Service: " + $svc.Status)
    if (-not (Test-Path $exe)) { Say "  (tailscale.exe not found in Program Files)"; return }
    $status = (& $exe status 2>&1 | Out-String).TrimEnd()
    foreach ($line in ($status -split "`r?`n")) { Say ("  " + $line) }
    $json = $null
    try { $json = (& $exe status --json 2>$null | Out-String) | ConvertFrom-Json } catch { $json = $null }
    if ($json) {
        if ($json.ExitNodeStatus -and $json.ExitNodeStatus.Online) {
            Verdict "WARN" "This PC sends its traffic through a Tailscale exit node. Local devices may not reach it unless 'Allow local network access' is on in Tailscale."
        }
        if ($json.Peer) {
            foreach ($prop in $json.Peer.PSObject.Properties) {
                $peer = $prop.Value
                if ($peer.OS -eq "android" -or $peer.OS -eq "iOS") {
                    $how = "not talking right now"
                    if ($peer.Active) {
                        if ($peer.CurAddr) { $how = "DIRECT (" + $peer.CurAddr + ")" } else { $how = "RELAYED through a Tailscale server (" + $peer.Relay + ")" }
                    }
                    Say ("  Phone '" + $peer.HostName + "': " + $how)
                    if ($peer.Active -and -not $peer.CurAddr) {
                        Verdict "WARN" ("The phone '" + $peer.HostName + "' reaches this PC through a Tailscale relay server, not directly. That is slow for Remote Desktop. At home, connect RDP to the local address instead.")
                    }
                }
            }
        }
    }
    Verdict "INFO" "Tailscale does not carry the broadcasts NDI uses to find sources. With Tailscale switched on on the phone, an NDI app often sees nothing. Turn it off on the phone while watching at home, or add this PC by its local address in the NDI app."
}

# ---------------------------------------------------------------- Premiere and NDI
$premiereIds = @()
$premiereListens = $false

Check "Premiere" {
    Head "Premiere Pro"
    $procs = Get-Process | Where-Object { $_.ProcessName -like "Adobe Premiere Pro*" }
    if (-not $procs) {
        Say "  Not running."
        Verdict "FAIL" "Premiere Pro is not running. Start it, open your sequence, then run this again while it plays."
    } else {
        foreach ($p in $procs) {
            $script:premiereIds += $p.Id
            $ver = ""
            try { $ver = $p.MainModule.FileVersionInfo.ProductVersion } catch { $ver = "?" }
            Say ("  Running: " + $p.ProcessName + "  version " + $ver + "  (process " + $p.Id + ")")
        }
    }
}

Check "NDI output" {
    Head "NDI: is anything on this PC offering a stream?"
    $found = @()
    $listening = Get-NetTCPConnection -State Listen -ErrorAction SilentlyContinue | Where-Object { $_.LocalPort -ge 5959 -and $_.LocalPort -le 6020 }
    foreach ($l in $listening) { $found += New-Object PSObject -Property @{ Port = [int]$l.LocalPort; Address = [string]$l.LocalAddress; Id = [int]$l.OwningProcess } }
    if ($found.Count -eq 0) {
        # That list can come back empty (seen in a Remote Desktop session). netstat reads the same table another way.
        foreach ($line in (& netstat.exe -ano 2>$null)) {
            if ([string]$line -match '^\s*TCP\s+(.+):(\d+)\s+(0\.0\.0\.0:0|\[::\]:0)\s+\S+\s+(\d+)\s*$') {
                $port = [int]$Matches[2]
                if ($port -ge 5959 -and $port -le 6020) { $found += New-Object PSObject -Property @{ Port = $port; Address = [string]$Matches[1]; Id = [int]$Matches[4] } }
            }
        }
    }
    # Last, simply knock on the ports: this works even when Windows will not say who owns them.
    $knocked = @()
    foreach ($port in 5960..5965) { if (Test-Port "127.0.0.1" $port) { $knocked += $port } }
    if ($found.Count -eq 0) {
        if ($knocked.Count -gt 0) { Say ("  Something answers on port " + ($knocked -join ", ") + ", but Windows did not say which program.") }
        else { Say "  Nothing is listening on the NDI ports (5959-6020)." }
    } else {
        foreach ($l in $found) {
            Say ("  port " + $l.Port + " on " + $l.Address + "  <-  " + (Process-Name $l.Id))
            if ($script:premiereIds -contains $l.Id) { $script:premiereListens = $true }
        }
    }
    if ($script:premiereIds.Count -gt 0) {
        # Port 5960 is NDI's own message port; each stream a program offers takes a port from 5961 up.
        $streams = @($knocked | Where-Object { $_ -ge 5961 })
        if ($script:premiereListens) {
            Verdict "OK" "Premiere is offering an NDI stream on this PC."
        } elseif ($found.Count -eq 0 -and $streams.Count -gt 0) {
            Verdict "INFO" ("A program on this PC is offering an NDI stream (port " + ($streams -join ", ") + "), but Windows did not say which one. If NDI output is ticked in Premiere's Playback preferences it is most likely Premiere. To be sure, right-click 'Diagnose (Windows).bat' and choose 'Run as administrator'.")
        } else {
            Verdict "FAIL" "Premiere is running but is NOT offering an NDI stream. In Premiere: Edit > Preferences > Playback: tick 'Enable Mercury Transmit', tick 'NDI output', untick 'Disable video output when in the background', press OK (nothing is sent while the Preferences window is open), then press play."
        }
    }
    Say ""
    Say "  Programs answering NDI's 'who is there?' broadcasts (mDNS, UDP 5353):"
    $mdns = Get-NetUDPEndpoint -LocalPort 5353 -ErrorAction SilentlyContinue
    if (-not $mdns) {
        Say "    none"
    } else {
        $names = @()
        foreach ($m in $mdns) { $names += (Process-Name $m.OwningProcess) }
        foreach ($n in ($names | Sort-Object -Unique)) { Say ("    " + $n) }
    }
}

Check "NDI installation" {
    Head "NDI software and settings"
    $found = @()
    foreach ($root in @("HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall\*", "HKLM:\SOFTWARE\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall\*")) {
        $found += @(Get-ItemProperty $root -ErrorAction SilentlyContinue | Where-Object { $_.DisplayName -like "*NDI*" })
    }
    if ($found.Count -eq 0) { Say "  NDI Tools: not installed (Premiere's own NDI output does not need it; NDI Studio Monitor from NDI Tools is the easy way to check the stream on this PC)." }
    foreach ($f in $found) { Say ("  Installed: " + $f.DisplayName + "  " + $f.DisplayVersion) }
    $plugins = Get-ChildItem (Join-Path $env:ProgramFiles "Adobe\Common\Plug-ins\7.0\MediaCore") -Filter "*NDI*" -ErrorAction SilentlyContinue
    foreach ($pl in $plugins) { Say ("  Premiere plug-in file: " + $pl.Name) }
    foreach ($cfg in @((Join-Path $env:ProgramData "NDI\ndi-config.v1.json"), (Join-Path $env:APPDATA "NDI\ndi-config.v1.json"))) {
        if (Test-Path $cfg) {
            Say ("  Settings file " + $cfg + ":")
            foreach ($line in (Get-Content $cfg -ErrorAction SilentlyContinue)) { Say ("      " + $line) }
        }
    }
}

# ---------------------------------------------------------------- firewall
Check "the firewall" {
    Head "Windows Firewall"
    foreach ($fp in Get-NetFirewallProfile) { Say ("  " + ([string]$fp.Name).PadRight(8) + " profile: firewall " + $(if ($fp.Enabled) { "ON" } else { "off" })) }
    Say ""
    Say "  Rules for Premiere Pro (reading these can take a while):"
    $filters = Get-NetFirewallApplicationFilter -ErrorAction SilentlyContinue | Where-Object { $_.Program -like "*Premiere Pro*" }
    $allowIn = $false
    $allowInUdp = $false
    $blockIn = $false
    $blockOut = @()
    $limitOut = 0
    if (-not $filters) {
        Say "    none"
    } else {
        foreach ($f in $filters) {
            $rule = $f | Get-NetFirewallRule -ErrorAction SilentlyContinue
            if (-not $rule) { continue }
            Say ("    " + ([string]$rule.Direction).PadRight(9) + ([string]$rule.Action).PadRight(7) + " enabled: " + ([string]$rule.Enabled).PadRight(6) + " profiles: " + ([string]$rule.Profile).PadRight(24) + " " + $rule.DisplayName)
            # What the rule covers: which protocol and ports of Premiere's, and which addresses on the other side.
            $proto = "Any"; $ports = "Any"; $remote = "Any"
            try {
                $pf = $rule | Get-NetFirewallPortFilter -ErrorAction SilentlyContinue
                if ($pf) { $proto = [string]$pf.Protocol; $ports = (@($pf.LocalPort) -join ",") }
                $af = $rule | Get-NetFirewallAddressFilter -ErrorAction SilentlyContinue
                if ($af) { $remote = (@($af.RemoteAddress) -join ",") }
            } catch { }
            if ($remote.Length -gt 60) { $remote = $remote.Substring(0, 57) + "..." }
            Say ("        protocol: " + $proto + "   Premiere's ports: " + $ports + "   other side: " + $remote)
            $wholeProto = ($proto -eq "Any") -or ($proto -eq "")
            $anyPorts = ($ports -eq "Any") -or ($ports -eq "")
            $anyRemote = ($remote -eq "Any") -or ($remote -eq "")
            if ([string]$rule.Direction -eq "Inbound" -and [string]$rule.Enabled -eq "True") {
                $applies = ([string]$rule.Profile -eq "Any") -or ($script:category -eq "") -or ([string]$rule.Profile -match $script:category)
                if ($applies -and [string]$rule.Action -eq "Block") { $blockIn = $true }
                if ($applies -and [string]$rule.Action -eq "Allow") {
                    $allowIn = $true
                    if ($wholeProto -or $proto -eq "UDP") { $allowInUdp = $true }
                }
            }
            if ([string]$rule.Direction -eq "Outbound" -and [string]$rule.Enabled -eq "True" -and [string]$rule.Action -eq "Block") {
                # A rule for every protocol, port and address stops NDI. One limited to some ports or addresses may leave it room.
                if ($wholeProto -and $anyPorts -and $anyRemote) { $blockOut += [string]$rule.DisplayName } else { $limitOut++ }
            }
        }
    }
    if ($blockIn) {
        Verdict "FAIL" "Windows Firewall has a rule that BLOCKS other devices from reaching Premiere (it is created when the firewall's question is closed or answered No). Windows Security > Firewall & network protection > Allow an app through firewall > Adobe Premiere Pro: tick Private and Public. A Block rule wins over an Allow rule, so delete the Block rule if it stays (Advanced settings > Inbound Rules)."
    } elseif (-not $allowIn) {
        Verdict "WARN" "Windows Firewall has no rule letting other devices reach Premiere on this network. Windows Security > Firewall & network protection > Allow an app through firewall > Adobe Premiere Pro: tick Private and Public."
    } elseif (-not $allowInUdp) {
        Verdict "WARN" "Windows Firewall lets other devices reach Premiere over TCP only. NDI also needs UDP: for answering the phone's search and for its usual way of sending video. Add an inbound Allow rule for Premiere with protocol UDP, local ports 5353 and 5959-7999 (the READ ME has the command). When several lines are pasted into PowerShell, the last one runs only after Enter is pressed."
    } else {
        Verdict "OK" "Windows Firewall lets other devices reach Premiere on this network."
    }
    if ($blockOut.Count -eq 0 -and $limitOut -gt 0) {
        Verdict "INFO" ("Windows Firewall limits what Premiere may send out (" + $limitOut + " rule(s), listed in the details with what each covers). NDI needs Premiere to send from UDP port 5353 and from ports 5959-7999 to this network.")
    }
    if ($blockOut.Count -gt 0) {
        Verdict "FAIL" ("A Windows Firewall rule blocks everything Premiere sends out: '" + $blockOut[0] + "'. NDI is sent BY Premiere: the announcement the phone finds it by, and the video itself. With this rule the phone finds nothing or shows no picture, whatever else is set right. If the rule is there to keep Premiere off the Internet, limit it to Internet addresses (the rule's Scope tab, Remote IP address) so that your home network stays open; the plugin's READ ME says how.")
    }
}

# ---------------------------------------------------------------- can the stream be reached on each address?
Check "the NDI ports" {
    Head "Can the NDI ports be reached on each address? (tested from this PC)"
    $targets = @("127.0.0.1") + $lanAddresses + $tailAddresses
    foreach ($ip in $targets) {
        $open = @()
        foreach ($port in 5960..5965) { if (Test-Port $ip $port) { $open += $port } }
        if ($open.Count -gt 0) { Say ("  " + $ip.PadRight(16) + " answering on port " + ($open -join ", ")) }
        else { Say ("  " + $ip.PadRight(16) + " no answer on 5960-5965") }
    }
    Say "  (A test from the same PC does not pass through the firewall, so 'answering' here does not prove the phone can get in.)"
}

# ---------------------------------------------------------------- AI Storyboard and its local services
Check "AI Storyboard" {
    Head "AI Storyboard plugin"
    $extRoot = Join-Path $env:APPDATA "Adobe\CEP\extensions"
    $dirs = Get-ChildItem $extRoot -Directory -ErrorAction SilentlyContinue | Where-Object { $_.Name -like "*aistoryboard*" }
    if (-not $dirs) {
        Say "  The extension is not installed for this Windows user."
        Verdict "WARN" "The AI Storyboard extension is not installed for this Windows user."
    }
    foreach ($d in $dirs) {
        $version = "?"
        $manifest = Join-Path $d.FullName "CSXS\manifest.xml"
        if (Test-Path $manifest) {
            try {
                $m = [regex]::Match((Get-Content $manifest -Raw), 'ExtensionBundleVersion="([^"]+)"')
                if ($m.Success) { $version = $m.Groups[1].Value }
            } catch { $version = "?" }
        }
        Say ("  Installed: " + $d.Name + "  version " + $version)
        Verdict "INFO" ("AI Storyboard " + $version + " is installed.")
    }
    Say ""
    Say "  Local services the plugin talks to:"
    $services = @(
        @{ Name = "ComfyUI (images and video)"; Port = 8188 },
        @{ Name = "Ollama (text model)"; Port = 11434 },
        @{ Name = "Qwen3-TTS voice server"; Port = 8017 }
    )
    foreach ($s in $services) {
        $up = Test-Port "127.0.0.1" $s.Port
        Say ("    " + $s.Name.PadRight(30) + " port " + ([string]$s.Port).PadRight(6) + $(if ($up) { "running" } else { "not running" }))
    }
    $qwen = Join-Path $env:LOCALAPPDATA "AI Storyboard\qwen-tts\.venv\Scripts\python.exe"
    Say ("    Qwen3-TTS installed: " + $(if (Test-Path $qwen) { "yes" } else { "no" }))
    Say "    (Ollama and the voice server are started by the plugin when needed, so 'not running' is normal when idle.)"
}

# ---------------------------------------------------------------- graphics card
Check "the graphics card" {
    Head "Graphics card"
    $smi = Get-Command "nvidia-smi.exe" -ErrorAction SilentlyContinue
    if ($smi) {
        $out = (& $smi.Source --query-gpu=name,driver_version,memory.used,memory.total --format=csv,noheader 2>&1 | Out-String).Trim()
        foreach ($line in ($out -split "`r?`n")) { Say ("  " + $line) }
    } else {
        foreach ($g in Get-CimInstance Win32_VideoController) { Say ("  " + $g.Name + "  driver " + $g.DriverVersion) }
    }
}

# ---------------------------------------------------------------- write it out
$stamp = Get-Date -Format "yyyy-MM-dd HH:mm"
$lines = New-Object System.Collections.Generic.List[string]
$lines.Add("AI Storyboard diagnostics   " + $stamp + "   (script revision 3)")
$lines.Add("")
$lines.Add("SUMMARY")
$lines.Add("-------")
$order = @("FAIL", "WARN", "OK", "INFO")
foreach ($level in $order) {
    foreach ($s in $summary) { if ($s.StartsWith("[" + $level + "]")) { $lines.Add($s); $lines.Add("") } }
}
if ($summary.Count -eq 0) { $lines.Add("(no findings)") }
$lines.Add("")
$lines.Add("DETAILS")
$lines.Add("-------")
$lines.AddRange($report)
$lines.Add("")
$lines.Add("This report stays on this PC. It contains this computer's name and network addresses.")

$target = Join-Path ([Environment]::GetFolderPath("Desktop")) "AI-Storyboard-diagnostics.txt"
try {
    $lines | Set-Content -Path $target -Encoding UTF8
} catch {
    $target = Join-Path $env:TEMP "AI-Storyboard-diagnostics.txt"
    $lines | Set-Content -Path $target -Encoding UTF8
}

Write-Host ""
foreach ($s in $summary) {
    $color = "Gray"
    if ($s.StartsWith("[FAIL]")) { $color = "Red" }
    elseif ($s.StartsWith("[WARN]")) { $color = "Yellow" }
    elseif ($s.StartsWith("[OK]")) { $color = "Green" }
    Write-Host $s -ForegroundColor $color
    Write-Host ""
}
Write-Host ("The full report is in: " + $target) -ForegroundColor Cyan
try { Start-Process notepad.exe $target } catch { }
