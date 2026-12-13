---
title: "Windows"
description: "What works on Windows today: local sandboxes through WSL2, and the cloud path."
---

Windows is **experimental**. This page is the honest version: what works
today, what local sandboxes need from native Windows, and the other two
paths that get you a sandbox.

## What works on native Windows

Everything that does not need a local VM: installing the CLI, `raytrace
setup`, the proxy and the local dashboard, and **cloud sandboxes**
([docs/cloud.md](cloud.md)).

## Local sandboxes from native Windows (experimental)

Local sandboxes (`raytrace sandbox create --local`) run in a Linux VM
managed by [Lima](https://lima-vm.io), which has no native Windows build.
From native Windows, RayTrace runs Lima and the VM inside your WSL2
distribution (the default one if it is WSL2, else the first WSL2 one;
Docker Desktop's internal distributions are ignored). The CLI, proxy and
dashboard stay on Windows; every `limactl` call goes through
`wsl.exe -d <distribution> --exec …`, and Lima is downloaded and checked
against its pinned checksum inside the distribution, under
`~/.raytrace/lima`.

`raytrace doctor` checks what that needs inside the distribution, each
missing piece with the command that fixes it:

- QEMU: `sudo apt install qemu-system-x86 qemu-utils` (on ARM,
  `qemu-system-arm`).
- Access to `/dev/kvm`: `sudo usermod -aG kvm $USER`, then `wsl --shutdown`.
  Without `/dev/kvm` the VM runs emulated and is very slow.
- **Mirrored networking.** The sandbox reports to the RayTrace proxy
  through the localhost of the machine running Lima. Under WSL's default
  `nat` mode that is WSL's localhost, not Windows', so the Windows proxy
  would never hear from it. Add this to `%UserProfile%\.wslconfig`
  (RayTrace never edits it for you), then run `wsl --shutdown`:

  ```ini
  [wsl2]
  networkingMode=mirrored
  ```

  Mirrored networking needs Windows 11 22H2 or newer. If you cannot use
  it, run RayTrace inside the distribution instead (path 1).

## Path 1: RayTrace itself inside WSL2

If mirrored networking is not available, run RayTrace inside a WSL2 Linux
distribution and it behaves like Linux, because it is Linux:

1. Install WSL2 with Ubuntu, from an admin PowerShell:

   ```powershell
   wsl --install
   ```

   Reboot if Windows asks, then open Ubuntu once to finish its setup.

2. Inside Ubuntu, install RayTrace. The npm package needs Node.js 22.16
   or newer; the PyPI package brings its own Node:

   ```sh
   uvx --from raytrace-cli raytrace doctor
   ```

   (or `npx -y @raytrace-cli/cli@latest doctor` with Node installed).

3. Follow the Linux requirements `doctor` prints there: Lima and QEMU
   (`sudo apt install qemu-system`), and access to `/dev/kvm`. Recent
   WSL2 on Windows 11 exposes `/dev/kvm`; if `doctor` reports no
   `/dev/kvm`, the VM runs emulated and is very slow, and cloud sandboxes
   (path 2) are the better choice on that machine.

4. Keep the project inside the WSL2 filesystem (for example under `~`),
   not under `/mnt/c`: the VM shares files with the sandbox, and the
   Windows mount is much slower for that.

Then create sandboxes as on Linux:

```sh
raytrace sandbox create --local
raytrace connect my-box --claude
```

## Path 2: cloud sandboxes from native Windows

No VM, no Lima, nothing to install beyond the CLI:

```sh
raytrace auth login
cd your-project
raytrace sandbox create
raytrace connect <sandbox-id> --claude
```

[docs/cloud.md](cloud.md) covers what gets uploaded, the limits, and how
to destroy a cloud sandbox when you are done.

## Reporting what you find

Windows feedback is genuinely useful here. If you try either path, open
an issue with:

- which path you took (native, WSL2, cloud) and your Windows version,
- the output of `raytrace doctor` (run it where you ran the CLI: inside
  WSL2 for path 1),
- what worked and what failed, with any secrets removed.
