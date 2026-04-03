import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { execSync } from "child_process";
import { writeFileSync, readFileSync, existsSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

const server = new McpServer({
  name: "hyperv",
  version: "1.0.0",
  description: "Hyper-V virtual machine management for Claude Code",
});

// Helper: run PowerShell command with admin privileges
function ps(command: string, timeoutMs = 30000): string {
  try {
    // Escape single quotes in the command for PowerShell
    const output = execSync(
      `powershell.exe -NoProfile -ExecutionPolicy Bypass -Command "${command.replace(/"/g, '\\"')}"`,
      { encoding: "utf-8", timeout: timeoutMs, windowsHide: true }
    );
    return output.trim();
  } catch (e: any) {
    throw new Error(e.stderr?.trim() || e.message);
  }
}

// Helper: run admin PowerShell via script file (for commands that need elevation)
function psAdmin(command: string, timeoutMs = 60000): string {
  const scriptPath = join(tmpdir(), `hyperv-mcp-${Date.now()}.ps1`);
  const outPath = join(tmpdir(), `hyperv-mcp-out-${Date.now()}.txt`);
  const errPath = join(tmpdir(), `hyperv-mcp-err-${Date.now()}.txt`);

  const script = `
$ErrorActionPreference = "Continue"
try {
  ${command} | Out-String | Out-File -FilePath "${outPath}" -Encoding UTF8
} catch {
  $_.Exception.Message | Out-File -FilePath "${errPath}" -Encoding UTF8
}
`;
  writeFileSync(scriptPath, script, "utf-8");

  try {
    execSync(
      `powershell.exe -Command "Start-Process powershell -ArgumentList '-ExecutionPolicy Bypass -File ${scriptPath}' -Verb RunAs -Wait"`,
      { encoding: "utf-8", timeout: timeoutMs, windowsHide: true }
    );

    if (existsSync(errPath)) {
      const err = readFileSync(errPath, "utf-8").trim();
      if (err) throw new Error(err);
    }

    if (existsSync(outPath)) {
      return readFileSync(outPath, "utf-8").trim();
    }
    return "Command completed (no output)";
  } finally {
    try {
      if (existsSync(scriptPath))
        execSync(`del "${scriptPath}"`, { windowsHide: true });
      if (existsSync(outPath))
        execSync(`del "${outPath}"`, { windowsHide: true });
      if (existsSync(errPath))
        execSync(`del "${errPath}"`, { windowsHide: true });
    } catch {}
  }
}

function ok(text: string) {
  return { content: [{ type: "text" as const, text }] };
}

function err(text: string) {
  return { content: [{ type: "text" as const, text }], isError: true as const };
}

// ============================================================
// VM MANAGEMENT TOOLS
// ============================================================

server.tool("list-vms", "List all Hyper-V virtual machines with state, CPU, memory, and uptime", {}, async () => {
  try {
    const output = psAdmin(
      "Get-VM | Select-Object Name,State,CPUUsage,@{N='MemoryMB';E={[math]::Round($_.MemoryAssigned/1MB)}},Uptime,Status | ConvertTo-Json -Depth 3"
    );
    return ok(output);
  } catch (e: any) {
    return err(e.message);
  }
});

server.tool(
  "get-vm",
  "Get detailed info about a specific VM including drives, network, and firmware",
  { name: z.string().describe("VM name") },
  async ({ name }) => {
    try {
      const output = psAdmin(`
$vm = Get-VM -Name '${name}'
$dvds = Get-VMDvdDrive -VMName '${name}' | Select-Object ControllerLocation,Path
$hdds = Get-VMHardDiskDrive -VMName '${name}' | Select-Object ControllerLocation,Path
$net = Get-VMNetworkAdapter -VMName '${name}' | Select-Object SwitchName,MacAddress,IPAddresses
$out = [PSCustomObject]@{
  Name = $vm.Name
  State = $vm.State.ToString()
  CPUCount = $vm.ProcessorCount
  MemoryMB = [math]::Round($vm.MemoryAssigned/1MB)
  MemoryStartupMB = [math]::Round($vm.MemoryStartup/1MB)
  Uptime = $vm.Uptime.ToString()
  Status = $vm.Status
  Generation = $vm.Generation
  DVDDrives = $dvds
  HardDrives = $hdds
  Network = $net
}
$out | ConvertTo-Json -Depth 4
`);
      return ok(output);
    } catch (e: any) {
      return err(e.message);
    }
  }
);

server.tool(
  "start-vm",
  "Start a Hyper-V virtual machine",
  { name: z.string().describe("VM name") },
  async ({ name }) => {
    try {
      psAdmin(`Start-VM -Name '${name}'`);
      return ok(`VM '${name}' started.`);
    } catch (e: any) {
      return err(e.message);
    }
  }
);

server.tool(
  "stop-vm",
  "Stop a Hyper-V virtual machine",
  {
    name: z.string().describe("VM name"),
    turnOff: z.boolean().optional().describe("Force turn off (like pulling power). Default: graceful shutdown"),
  },
  async ({ name, turnOff }) => {
    try {
      const cmd = turnOff
        ? `Stop-VM -Name '${name}' -TurnOff -Force`
        : `Stop-VM -Name '${name}' -Force`;
      psAdmin(cmd);
      return ok(`VM '${name}' stopped.`);
    } catch (e: any) {
      return err(e.message);
    }
  }
);

server.tool(
  "restart-vm",
  "Restart a Hyper-V virtual machine",
  { name: z.string().describe("VM name") },
  async ({ name }) => {
    try {
      psAdmin(`Restart-VM -Name '${name}' -Force`);
      return ok(`VM '${name}' restarted.`);
    } catch (e: any) {
      return err(e.message);
    }
  }
);

server.tool(
  "create-vm",
  "Create a new Hyper-V Gen 2 VM",
  {
    name: z.string().describe("VM name"),
    memoryGB: z.number().optional().describe("Startup memory in GB (default: 2)"),
    cpuCount: z.number().optional().describe("Number of vCPUs (default: 2)"),
    diskSizeGB: z.number().optional().describe("VHD size in GB (default: 40)"),
    switchName: z.string().optional().describe("Virtual switch name"),
    isoPath: z.string().optional().describe("Path to ISO to attach"),
  },
  async ({ name, memoryGB = 2, cpuCount = 2, diskSizeGB = 40, switchName, isoPath }) => {
    try {
      const vhdPath = `C:\\CyberLab\\VHDs\\${name}.vhdx`;
      const vmPath = `C:\\CyberLab\\VMs`;
      let cmd = `
New-VHD -Path '${vhdPath}' -SizeBytes ${diskSizeGB}GB -Dynamic | Out-Null
New-VM -Name '${name}' -MemoryStartupBytes ${memoryGB}GB -VHDPath '${vhdPath}' -Generation 2 -Path '${vmPath}'`;
      if (switchName) cmd += ` -SwitchName '${switchName}'`;
      cmd += ` | Out-Null
Set-VM -Name '${name}' -ProcessorCount ${cpuCount} -AutomaticCheckpointsEnabled $false
Set-VMFirmware -VMName '${name}' -EnableSecureBoot Off`;
      if (isoPath) {
        cmd += `
Add-VMDvdDrive -VMName '${name}' -Path '${isoPath}'`;
      }
      cmd += `
Get-VM -Name '${name}' | Select-Object Name,State,ProcessorCount,@{N='MemoryGB';E={$_.MemoryStartup/1GB}},Generation | ConvertTo-Json`;
      const output = psAdmin(cmd);
      return ok(output);
    } catch (e: any) {
      return err(e.message);
    }
  }
);

server.tool(
  "remove-vm",
  "Delete a VM and optionally its VHD files",
  {
    name: z.string().describe("VM name"),
    deleteDisks: z.boolean().optional().describe("Also delete VHD files (default: false)"),
  },
  async ({ name, deleteDisks }) => {
    try {
      let cmd = `
Stop-VM -Name '${name}' -TurnOff -Force -ErrorAction SilentlyContinue
Start-Sleep 2`;
      if (deleteDisks) {
        cmd += `
$hdds = Get-VMHardDiskDrive -VMName '${name}'
foreach ($h in $hdds) { if (Test-Path $h.Path) { Remove-Item $h.Path -Force } }`;
      }
      cmd += `
Remove-VM -Name '${name}' -Force`;
      psAdmin(cmd);
      return ok(`VM '${name}' removed.${deleteDisks ? " VHDs deleted." : ""}`);
    } catch (e: any) {
      return err(e.message);
    }
  }
);

// ============================================================
// VM SCREENSHOT
// ============================================================

server.tool(
  "vm-screenshot",
  "Capture a screenshot of a running VM's display and save to a file",
  {
    name: z.string().describe("VM name"),
    outputPath: z.string().optional().describe("Output PNG path (default: C:\\CyberLab\\screenshot-<name>.png)"),
  },
  async ({ name, outputPath }) => {
    const outFile = outputPath || `C:\\CyberLab\\screenshot-${name.replace(/[^a-zA-Z0-9-]/g, "_")}.png`;
    try {
      // Use full-screen capture focused on vmconnect window
      psAdmin(`
Add-Type -AssemblyName System.Drawing
Add-Type -AssemblyName System.Windows.Forms

# Try to find and activate vmconnect for this VM
$procs = Get-Process vmconnect -ErrorAction SilentlyContinue
$found = $false

Add-Type @'
using System;
using System.Runtime.InteropServices;
public class Win32 {
    [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
    [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr hWnd, out RECT lpRect);
    [StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left, Top, Right, Bottom; }
}
'@

foreach ($p in $procs) {
    if ($p.MainWindowTitle -like "*${name}*") {
        [Win32]::SetForegroundWindow($p.MainWindowHandle) | Out-Null
        Start-Sleep -Milliseconds 500
        $rect = New-Object Win32+RECT
        [Win32]::GetWindowRect($p.MainWindowHandle, [ref]$rect) | Out-Null
        $w = $rect.Right - $rect.Left
        $h = $rect.Bottom - $rect.Top
        if ($w -gt 0 -and $h -gt 0) {
            $bmp = New-Object System.Drawing.Bitmap($w, $h)
            $g = [System.Drawing.Graphics]::FromImage($bmp)
            $g.CopyFromScreen($rect.Left, $rect.Top, 0, 0, [System.Drawing.Size]::new($w, $h))
            $g.Dispose()
            $bmp.Save('${outFile}', [System.Drawing.Imaging.ImageFormat]::Png)
            $bmp.Dispose()
            $found = $true
            break
        }
    }
}

if (-not $found) {
    # Fallback: open vmconnect, wait, then capture
    vmconnect localhost '${name}'
    Start-Sleep 3
    $screen = [System.Windows.Forms.Screen]::PrimaryScreen
    $bmp = New-Object System.Drawing.Bitmap($screen.Bounds.Width, $screen.Bounds.Height)
    $g = [System.Drawing.Graphics]::FromImage($bmp)
    $g.CopyFromScreen(0, 0, 0, 0, $screen.Bounds.Size)
    $g.Dispose()
    $bmp.Save('${outFile}', [System.Drawing.Imaging.ImageFormat]::Png)
    $bmp.Dispose()
}
`, 30000);
      return ok(`Screenshot saved to ${outFile}`);
    } catch (e: any) {
      return err(e.message);
    }
  }
);

// ============================================================
// VM KEYBOARD INPUT
// ============================================================

server.tool(
  "vm-type-text",
  "Type text into a VM's keyboard using WMI virtual keyboard",
  {
    name: z.string().describe("VM name"),
    text: z.string().describe("Text to type"),
  },
  async ({ name, text }) => {
    try {
      // Escape text for PowerShell
      const escaped = text.replace(/'/g, "''").replace(/\\/g, "\\\\");
      psAdmin(`
$vm = Get-WmiObject -Namespace 'root\\virtualization\\v2' -Class Msvm_ComputerSystem -Filter "ElementName='${name}'"
$kb = Get-WmiObject -Namespace 'root\\virtualization\\v2' -Query "ASSOCIATORS OF {\$(\$vm.__PATH)} WHERE ResultClass=Msvm_Keyboard"
if ($kb) {
    $kb.TypeText('${escaped}') | Out-Null
    'Typed text successfully'
} else {
    throw 'Could not get keyboard handle'
}
`);
      return ok(`Typed text into '${name}'.`);
    } catch (e: any) {
      return err(e.message);
    }
  }
);

server.tool(
  "vm-press-key",
  "Press a key or key combination in a VM (e.g., Enter, Tab, Ctrl+C)",
  {
    name: z.string().describe("VM name"),
    key: z.string().describe("Key to press: Enter, Tab, Escape, F1-F12, Up, Down, Left, Right, Backspace, Delete, Home, End, or a single character"),
    modifiers: z.array(z.enum(["Ctrl", "Alt", "Shift"])).optional().describe("Modifier keys to hold"),
  },
  async ({ name, key, modifiers = [] }) => {
    try {
      // Virtual key code mapping
      const keyMap: Record<string, number> = {
        Enter: 0x0d, Tab: 0x09, Escape: 0x1b, Space: 0x20,
        Backspace: 0x08, Delete: 0x2e, Home: 0x24, End: 0x23,
        Up: 0x26, Down: 0x28, Left: 0x25, Right: 0x27,
        PageUp: 0x21, PageDown: 0x22,
        F1: 0x70, F2: 0x71, F3: 0x72, F4: 0x73,
        F5: 0x74, F6: 0x75, F7: 0x76, F8: 0x77,
        F9: 0x78, F10: 0x79, F11: 0x7a, F12: 0x7b,
      };
      const modMap: Record<string, number> = {
        Ctrl: 0x11, Alt: 0x12, Shift: 0x10,
      };

      const vk = keyMap[key] ?? key.toUpperCase().charCodeAt(0);

      let pressCmd = "";
      let releaseCmd = "";
      for (const mod of modifiers) {
        pressCmd += `$kb.PressKey(${modMap[mod]}) | Out-Null\n`;
        releaseCmd = `$kb.ReleaseKey(${modMap[mod]}) | Out-Null\n` + releaseCmd;
      }

      psAdmin(`
$vm = Get-WmiObject -Namespace 'root\\virtualization\\v2' -Class Msvm_ComputerSystem -Filter "ElementName='${name}'"
$kb = Get-WmiObject -Namespace 'root\\virtualization\\v2' -Query "ASSOCIATORS OF {\$(\$vm.__PATH)} WHERE ResultClass=Msvm_Keyboard"
if ($kb) {
    ${pressCmd}
    $kb.PressKey(${vk}) | Out-Null
    Start-Sleep -Milliseconds 100
    $kb.ReleaseKey(${vk}) | Out-Null
    ${releaseCmd}
    'Key pressed'
} else {
    throw 'Could not get keyboard handle'
}
`);
      return ok(`Pressed ${modifiers.length ? modifiers.join("+") + "+" : ""}${key} in '${name}'.`);
    } catch (e: any) {
      return err(e.message);
    }
  }
);

// ============================================================
// VIRTUAL SWITCH MANAGEMENT
// ============================================================

server.tool("list-switches", "List all Hyper-V virtual switches", {}, async () => {
  try {
    const output = psAdmin(
      "Get-VMSwitch | Select-Object Name,SwitchType,NetAdapterInterfaceDescription | ConvertTo-Json -Depth 2"
    );
    return ok(output);
  } catch (e: any) {
    return err(e.message);
  }
});

server.tool(
  "create-switch",
  "Create a new Hyper-V virtual switch",
  {
    name: z.string().describe("Switch name"),
    type: z.enum(["Internal", "Private", "External"]).describe("Switch type"),
    netAdapter: z.string().optional().describe("Network adapter name (required for External)"),
  },
  async ({ name, type, netAdapter }) => {
    try {
      let cmd = `New-VMSwitch -Name '${name}' -SwitchType ${type}`;
      if (type === "External" && netAdapter) {
        cmd = `New-VMSwitch -Name '${name}' -NetAdapterName '${netAdapter}'`;
      }
      cmd += " | Select-Object Name,SwitchType | ConvertTo-Json";
      const output = psAdmin(cmd);
      return ok(output);
    } catch (e: any) {
      return err(e.message);
    }
  }
);

// ============================================================
// DVD / ISO MANAGEMENT
// ============================================================

server.tool(
  "add-dvd",
  "Attach an ISO to a VM's DVD drive",
  {
    name: z.string().describe("VM name"),
    isoPath: z.string().describe("Full path to ISO file"),
  },
  async ({ name, isoPath }) => {
    try {
      psAdmin(`Add-VMDvdDrive -VMName '${name}' -Path '${isoPath}'`);
      return ok(`ISO attached to '${name}': ${isoPath}`);
    } catch (e: any) {
      return err(e.message);
    }
  }
);

server.tool(
  "remove-dvd",
  "Remove or eject DVD drive from a VM",
  {
    name: z.string().describe("VM name"),
    ejectOnly: z.boolean().optional().describe("Just eject the ISO, keep the drive (default: remove drive)"),
  },
  async ({ name, ejectOnly }) => {
    try {
      if (ejectOnly) {
        psAdmin(`Get-VMDvdDrive -VMName '${name}' | ForEach-Object { Set-VMDvdDrive -VMName '${name}' -ControllerNumber $_.ControllerNumber -ControllerLocation $_.ControllerLocation -Path $null }`);
      } else {
        psAdmin(`Get-VMDvdDrive -VMName '${name}' | ForEach-Object { Remove-VMDvdDrive -VMName '${name}' -ControllerNumber $_.ControllerNumber -ControllerLocation $_.ControllerLocation }`);
      }
      return ok(`DVD ${ejectOnly ? "ejected" : "removed"} from '${name}'.`);
    } catch (e: any) {
      return err(e.message);
    }
  }
);

// ============================================================
// NETWORK MANAGEMENT
// ============================================================

server.tool(
  "set-vm-ip",
  "Configure a static IP on the host-side virtual adapter for a switch",
  {
    switchName: z.string().describe("Virtual switch name"),
    ipAddress: z.string().describe("IP address (e.g., 10.0.99.1)"),
    prefixLength: z.number().optional().describe("Subnet prefix length (default: 24)"),
  },
  async ({ switchName, ipAddress, prefixLength = 24 }) => {
    try {
      psAdmin(`
$adapter = Get-NetAdapter | Where-Object { $_.Name -like '*${switchName}*' }
if ($adapter) {
    $existing = Get-NetIPAddress -InterfaceIndex $adapter.ifIndex -AddressFamily IPv4 -ErrorAction SilentlyContinue | Where-Object { $_.IPAddress -eq '${ipAddress}' }
    if (-not $existing) {
        New-NetIPAddress -InterfaceIndex $adapter.ifIndex -IPAddress '${ipAddress}' -PrefixLength ${prefixLength} | Out-Null
        'Assigned ${ipAddress}/${prefixLength}'
    } else {
        'IP already assigned'
    }
} else {
    throw 'Adapter not found for switch ${switchName}'
}
`);
      return ok(`IP ${ipAddress}/${prefixLength} configured on ${switchName}.`);
    } catch (e: any) {
      return err(e.message);
    }
  }
);

// ============================================================
// VM CHECKPOINT (SNAPSHOT) MANAGEMENT
// ============================================================

server.tool(
  "create-checkpoint",
  "Create a checkpoint (snapshot) of a VM",
  {
    name: z.string().describe("VM name"),
    checkpointName: z.string().optional().describe("Checkpoint name"),
  },
  async ({ name, checkpointName }) => {
    try {
      const cpName = checkpointName || `checkpoint-${Date.now()}`;
      psAdmin(`Checkpoint-VM -Name '${name}' -SnapshotName '${cpName}'`);
      return ok(`Checkpoint '${cpName}' created for '${name}'.`);
    } catch (e: any) {
      return err(e.message);
    }
  }
);

server.tool(
  "restore-checkpoint",
  "Restore a VM to a checkpoint",
  {
    name: z.string().describe("VM name"),
    checkpointName: z.string().describe("Checkpoint name to restore"),
  },
  async ({ name, checkpointName }) => {
    try {
      psAdmin(`Restore-VMCheckpoint -VMName '${name}' -Name '${checkpointName}' -Confirm:$false`);
      return ok(`VM '${name}' restored to checkpoint '${checkpointName}'.`);
    } catch (e: any) {
      return err(e.message);
    }
  }
);

server.tool(
  "list-checkpoints",
  "List all checkpoints for a VM",
  { name: z.string().describe("VM name") },
  async ({ name }) => {
    try {
      const output = psAdmin(
        `Get-VMCheckpoint -VMName '${name}' | Select-Object Name,CreationTime,ParentCheckpointName | ConvertTo-Json -Depth 2`
      );
      return ok(output || "No checkpoints found.");
    } catch (e: any) {
      return err(e.message);
    }
  }
);

// ============================================================
// BOOT ORDER
// ============================================================

server.tool(
  "set-boot-order",
  "Set VM boot order (e.g., boot from HDD instead of DVD)",
  {
    name: z.string().describe("VM name"),
    bootFirst: z.enum(["HDD", "DVD", "Network"]).describe("Device to boot first"),
  },
  async ({ name, bootFirst }) => {
    try {
      let cmd = "";
      switch (bootFirst) {
        case "HDD":
          cmd = `$d = Get-VMHardDiskDrive -VMName '${name}' | Select-Object -First 1; Set-VMFirmware -VMName '${name}' -FirstBootDevice $d`;
          break;
        case "DVD":
          cmd = `$d = Get-VMDvdDrive -VMName '${name}' | Select-Object -First 1; Set-VMFirmware -VMName '${name}' -FirstBootDevice $d`;
          break;
        case "Network":
          cmd = `$d = Get-VMNetworkAdapter -VMName '${name}' | Select-Object -First 1; Set-VMFirmware -VMName '${name}' -FirstBootDevice $d`;
          break;
      }
      psAdmin(cmd);
      return ok(`Boot order set: ${bootFirst} first for '${name}'.`);
    } catch (e: any) {
      return err(e.message);
    }
  }
);

// ============================================================
// EXECUTE COMMAND IN VM (via PowerShell Direct)
// ============================================================

server.tool(
  "vm-execute",
  "Execute a command inside a running VM via PowerShell Direct (requires credentials)",
  {
    name: z.string().describe("VM name"),
    command: z.string().describe("Command to execute inside the VM"),
    username: z.string().describe("VM username"),
    password: z.string().describe("VM password"),
    isLinux: z.boolean().optional().describe("If true, wraps command for Linux VMs"),
  },
  async ({ name, command, username, password, isLinux }) => {
    try {
      const escapedCmd = command.replace(/'/g, "''");
      const escapedPwd = password.replace(/'/g, "''");
      let cmd: string;

      if (isLinux) {
        cmd = `
$pw = ConvertTo-SecureString '${escapedPwd}' -AsPlainText -Force
$cred = New-Object System.Management.Automation.PSCredential('${username}', $pw)
Invoke-Command -VMName '${name}' -Credential $cred -ScriptBlock { bash -c '${escapedCmd}' } -ErrorAction Stop
`;
      } else {
        cmd = `
$pw = ConvertTo-SecureString '${escapedPwd}' -AsPlainText -Force
$cred = New-Object System.Management.Automation.PSCredential('${username}', $pw)
Invoke-Command -VMName '${name}' -Credential $cred -ScriptBlock { ${escapedCmd} } -ErrorAction Stop
`;
      }
      const output = psAdmin(cmd, 120000);
      return ok(output);
    } catch (e: any) {
      return err(e.message);
    }
  }
);

// ============================================================
// START SERVER
// ============================================================

const transport = new StdioServerTransport();
await server.connect(transport);
