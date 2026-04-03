# hyperv-mcp

A [Model Context Protocol (MCP)](https://modelcontextprotocol.io/) server that gives Claude Code full control over Hyper-V virtual machines on Windows. Manage VMs, snapshots, networking, and more through natural language.

## Available Tools

### VM Management
| Tool | Description |
|------|-------------|
| `list-vms` | List all VMs with state, CPU, memory, and uptime |
| `get-vm` | Get detailed info about a specific VM (drives, network, firmware) |
| `create-vm` | Create a new Gen 2 VM with configurable CPU, memory, disk, switch, and ISO |
| `remove-vm` | Delete a VM and optionally its VHD files |
| `start-vm` | Start a VM |
| `stop-vm` | Stop a VM (graceful shutdown or force turn-off) |
| `restart-vm` | Restart a VM |

### VM Interaction
| Tool | Description |
|------|-------------|
| `vm-screenshot` | Capture a screenshot of a running VM's display |
| `vm-type-text` | Type text into a VM's keyboard via WMI |
| `vm-press-key` | Press a key or key combination (Enter, Ctrl+C, F-keys, etc.) |
| `vm-execute` | Run a command inside a VM via PowerShell Direct (Windows & Linux guests) |

### Networking
| Tool | Description |
|------|-------------|
| `list-switches` | List all Hyper-V virtual switches |
| `create-switch` | Create a new virtual switch (Internal, Private, or External) |
| `set-vm-ip` | Configure a static IP on the host-side virtual adapter |

### DVD / ISO
| Tool | Description |
|------|-------------|
| `add-dvd` | Attach an ISO to a VM's DVD drive |
| `remove-dvd` | Remove or eject a DVD drive from a VM |

### Checkpoints (Snapshots)
| Tool | Description |
|------|-------------|
| `create-checkpoint` | Create a checkpoint of a VM |
| `restore-checkpoint` | Restore a VM to a checkpoint |
| `list-checkpoints` | List all checkpoints for a VM |

### Boot Configuration
| Tool | Description |
|------|-------------|
| `set-boot-order` | Set VM boot order (HDD, DVD, or Network first) |

## Prerequisites

- Windows 10/11 Pro or Windows Server with Hyper-V enabled
- Node.js 18+
- Administrator privileges (the server elevates PowerShell commands as needed)

## Installation

```bash
git clone https://github.com/danielbherold/hyperv-mcp.git
cd hyperv-mcp
npm install
npm run build
```

## Register with Claude Code

```bash
claude mcp add hyperv -- node C:/CyberLab/hyperv-mcp/dist/index.js
```

Or add it manually to your Claude Code MCP config:

```json
{
  "mcpServers": {
    "hyperv": {
      "command": "node",
      "args": ["C:/CyberLab/hyperv-mcp/dist/index.js"]
    }
  }
}
```

## Usage

Once registered, you can ask Claude Code things like:

- "List all my VMs"
- "Create a new Ubuntu VM with 4GB RAM and attach the ISO at C:\ISOs\ubuntu.iso"
- "Take a screenshot of the Windows-Server VM"
- "Type 'whoami' and press Enter in the Linux VM"
- "Create a checkpoint before I make changes"

## License

MIT
