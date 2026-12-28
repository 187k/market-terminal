# Deploying on a home Proxmox server

A step-by-step path from this repository on the development PC to the whole platform running in a virtual machine on a home Proxmox VE server. The general production notes (backups, updates, retention, security) are in [deployment.md](deployment.md); this page adds the Proxmox, home-network and "how does the code get there" parts.

The result: one Debian VM with Docker running collector, engine, API, dashboard, PostgreSQL and Redis. The code arrives through git; secrets (`.env`) are copied separately and never go into git.

## 0. Choose how you will open the dashboard

| Option | Good for | Needs |
| --- | --- | --- |
| **A. SSH tunnel** | Only you, from your PC; nothing exposed | Nothing extra |
| **B. Home network (LAN)** | Any device at home | A one-file port override (§6.2) |
| **C. Tailscale** | You, from anywhere, with HTTPS; no open ports | A free Tailscale account |
| **D. Public HTTPS (Caddy)** | A real domain on the internet | A domain, ports 80/443 forwarded on the router, no CGNAT |

A, B and C use the base `docker-compose.yml`. D uses the production override `docker-compose.prod.yml` exactly as in [deployment.md](deployment.md). Start with A or B; you can switch later without losing data.

## 1. Before you start

1. **Stop the stack on the development PC once the server takes over.** Two running engines would send every Telegram message twice and double the load on the exchanges' rate limits. On the PC: `docker compose --profile app down` (the data volume stays).
2. **Commit and push your current changes** so the server gets them (§4).
3. **Check that the home network reaches all seven exchanges without a VPN.** Run this on any Linux machine at home (or later on the VM). Every line should print `200` (`302` for Telegram):

   ```bash
   for u in https://api.bybit.com/v5/market/time https://fapi.binance.com/fapi/v1/time \
     https://api.mexc.com/api/v1/contract/ping https://contract.mexc.com/api/v1/contract/ping \
     https://api.bitget.com/api/v2/public/time https://open-api.bingx.com/openApi/swap/v2/server/time \
     https://api.gateio.ws/api/v4/spot/time https://api.coingecko.com/api/v3/ping https://api.telegram.org/; do
     printf '%-58s %s\n' "$u" "$(curl -s -o /dev/null -w '%{http_code}' --max-time 10 "$u")"
   done
   curl -s -o /dev/null -w 'hyperliquid %{http_code}\n' -X POST -H 'content-type: application/json' \
     -d '{"type":"allMids"}' https://api.hyperliquid.xyz/info
   ```

   A `403` or `451` means that exchange refuses your country or IP; the platform then shows it as down with the reason. Do not route the server through Cloudflare WARP or a shared VPN (Binance bans shared exits with HTTP 418).

## 2. Create the VM in Proxmox

1. **ISO:** in the Proxmox web UI open *local (pve) → ISO Images → Download from URL* and download the current Debian stable "netinst" image (Debian 13) from debian.org.
2. **Create VM** (top right). Values that matter:

   | Tab | Setting |
   | --- | --- |
   | General | Name `mip`; tick **Start at boot** |
   | OS | The Debian ISO; type Linux 6.x |
   | System | Machine q35; tick **QEMU Agent** |
   | Disks | 40 GB, bus VirtIO SCSI single, tick **Discard** (and SSD emulation on SSD storage; for a ZFS mirror of HDDs see §2a) |
   | CPU | 2 cores, type **host** |
   | Memory | 4096 MB |
   | Network | Bridge `vmbr0`, model VirtIO |

   Measured use is about 1 GB of RAM and under one core for all containers; that was before candles, trade flow and Stage 8: with the current defaults (35 days of candles, 7 days of snapshots and flow) expect about 19 GB of database (estimate from measured row sizes). 2 vCPU / 4 GB / 40 GB leaves room for image builds and backups.
3. **Install Debian:** start the VM, open its console, choose the plain installer. At *Software selection* untick the desktop and tick only **SSH server** and **standard system utilities**. Create a normal user (below: `mip`).
4. **Fixed address:** give the VM a DHCP reservation on your router (simplest), so its IP never changes. Below it is `192.168.1.50`; use yours.
5. In the VM console, as root:

   ```bash
   apt update && apt install -y qemu-guest-agent sudo git curl ufw unattended-upgrades
   systemctl enable --now qemu-guest-agent
   usermod -aG sudo mip
   timedatectl            # "System clock synchronized: yes"
   ```

Docker inside an LXC container also works on Proxmox (with `nesting=1`), but a VM avoids the storage-driver and AppArmor quirks and is what this guide assumes. For the container variant see §2b.

If the SSD is too small for the database, put the VM (or just its database disk) on a ZFS mirror of two hard disks. Read §2a before creating the VM; it changes the *Disks* row.

## 2a. Storage on a ZFS mirror (RAID 1) of HDDs

A ZFS mirror writes every block to both disks. The pool keeps working, and no data is lost, when **one** disk fails. Usable space is that of the smaller disk. Writes run at the speed of one disk; reads can use both. A disk can be replaced while the VM keeps running.

A mirror is not a backup. It does not help against deleting data, a bad update, a corrupted database, a failed controller, a fire, or both disks failing together (likely if they are the same age and batch). Keep the backups in §8 as well.

### What the database needs

| Data | Where | Importance |
| --- | --- | --- |
| Scanner settings, signal history, outcomes, liquidations, funding and candle history | PostgreSQL in the VM | Must survive: back it up |
| Per-minute market snapshots | PostgreSQL | The bulk of the size. They refill by themselves (the 4 h open-interest window works again after 4 h) and are excluded from dumps on purpose |
| Live state, bans, sessions | Redis (no persistence anyway) | Nothing to keep |
| `.env` (Telegram tokens, passwords) | VM disk | Must survive: it is in the VM backup |

Expect about 19 GB of database with the current defaults (an estimate, see [stage-8-demo-trading.md](stage-8-demo-trading.md) §6), and it grows with `MARKET_SNAPSHOT_RETENTION_DAYS` and the universe size. Size the disk from what `docker compose exec postgres psql -U mip -c "select pg_size_pretty(pg_database_size('mip'))"` shows on the PC, not from a guess.

### Rules

1. **Backups still go off the pool** (§8): a different disk, a NAS or Proxmox Backup Server. Test a restore once.
2. **Two disks of the same size.** The mirror is as large as the smaller one. Ideally buy them at different times or from different batches, so they do not wear out together.
3. **Proxmox itself on a separate disk** (the SSD). Then a dead data disk never takes the host down.
4. **Watch the disks.** Install `smartmontools` on the host (`apt install smartmontools`); check `smartctl -H /dev/sdX` and the reallocated and pending sector counts now and then. Configure a notification target in *Datacenter → Notifications* so Proxmox emails you about SMART and ZFS events. The mirror only protects you if you notice the first failure and replace the disk before the second one goes.
5. **Keep the pool under about 80 % full.** ZFS slows down sharply when almost full.

### Create the pool

On the Proxmox host shell, use stable disk names, not `/dev/sdX`:

```bash
ls -l /dev/disk/by-id/ | grep -v part      # pick the ata-* / wwn-* names of the two data disks
```

```bash
zpool create -f -o ashift=12 hdd1 mirror \
  /dev/disk/by-id/ata-DISK_A \
  /dev/disk/by-id/ata-DISK_B
zfs set compression=lz4 hdd1
zfs set atime=off hdd1
zpool status hdd1       # one "mirror-0" with both disks ONLINE
```

`ashift=12` (4 KiB sectors) is right for current HDDs and cannot be changed later. The same can be done in the web UI (*node → Disks → ZFS → Create: ZFS*, RAID Level *Mirror*). Then register the pool as Proxmox storage (the UI does this for you if *Add Storage* is ticked):

```bash
pvesm add zfspool hdd1 --pool hdd1 --content images,rootdir --sparse 1
```

Debian's `zfsutils` already schedules a monthly scrub; on a mirror it also repairs damaged blocks from the other disk. Check `zpool status` after it.

If you start with one disk and buy the second later, create the pool with a single disk and add the second one with `zpool attach hdd1 /dev/disk/by-id/ata-DISK_A /dev/disk/by-id/ata-DISK_B`; it becomes a mirror after the resilver.

Limit ZFS's RAM cache so the VM keeps its 4 GB, if the host has little memory (check with `arc_summary | head -30`; on a 16 GB host, 2 GiB is plenty for this load):

```bash
echo "options zfs zfs_arc_max=2147483648" > /etc/modprobe.d/zfs.conf
update-initramfs -u -k all
echo 2147483648 > /sys/module/zfs/parameters/zfs_arc_max     # applies now, without a reboot
```

### Create the VM

Two ways; pick one.

**Whole VM on the mirror (simplest).** As §2, with these differences on the *Disks* tab:

| Setting | Value |
| --- | --- |
| Storage | `hdd1` |
| Disk size | Database size (see above) plus room for images, logs and backups; 60 to 100 GB is comfortable. A ZFS volume is thin-provisioned and can be grown later |
| Bus / device | VirtIO SCSI single, as in §2 |
| Discard | May stay on (ZFS frees the blocks); **SSD emulation off**, because these disks are not SSDs |
| Cache | Default (no cache). Do not use *writeback*: it risks the database on a power cut |
| IO thread | On |

**System on the SSD, Docker data on the mirror.** Create the VM as in §2 (40 GB on the SSD storage), then in *VM → Hardware → Add → Hard Disk* add a second disk on `hdd1` (size as above; same settings as the table, no SSD emulation). In the VM, before installing Docker in §3, format it and mount it where Docker keeps images and volumes, including the PostgreSQL data:

```bash
lsblk                                    # the new disk, e.g. /dev/sdb, with no partitions
sudo mkfs.ext4 -L dockerdata /dev/sdb
sudo mkdir -p /var/lib/docker
echo "LABEL=dockerdata /var/lib/docker ext4 defaults,noatime 0 2" | sudo tee -a /etc/fstab
sudo mount -a && df -h /var/lib/docker
```

The Proxmox backup of the VM includes both disks.

Leave ZFS `sync=standard` (the default). Do not set `sync=disabled` and do not turn off PostgreSQL `fsync` or `synchronous_commit` to "speed up" the HDD: the engine records a signal before it announces it, so a commit lost in a power cut could make a restarted engine announce the same signal twice.

### Is the HDD fast enough?

The platform writes in batches (per-minute snapshots, signal changes; the 1-second Redis publish never touches the disk), so a pair of HDDs is normally enough. The limit on an HDD is the number of synchronous commits per second, not throughput, and a mirror does not raise it. Measure it instead of guessing, after §6.1 (it prints how many synchronous writes per second the disk can do; a single HDD typically manages on the order of 100):

```bash
docker compose exec postgres pg_test_fsync -f /tmp/pgfsync.tmp
```

and during the 24 h soak watch the pool's load on the Proxmox host:

```bash
zpool iostat -v hdd1 5        # operations and bandwidth per disk, every 5 s
```

If the disks sit near 100 % busy, or the dashboard's connection and signal delays grow, first lower the load (a smaller universe, a lower `MARKET_SNAPSHOT_RETENTION_DAYS`, which also shrinks the database), and only then consider a larger SSD. This platform has not been measured on spinning disks yet; record the result of the soak here once it is done.

### When a disk fails

1. `zpool status hdd1` shows `DEGRADED` and names the failed disk. The VM keeps running; there is no need to stop it.
2. Order a disk of the same size or larger. Do not wait long: until it is replaced there is no redundancy.
3. Physically swap the disk (power off the host if it has no hot-swap bays), then:

   ```bash
   zpool replace hdd1 /dev/disk/by-id/ata-OLD_DISK /dev/disk/by-id/ata-NEW_DISK
   zpool status hdd1        # shows "resilver in progress"; the pool is healthy when it ends
   ```

4. If both disks are lost, the pool is gone: recreate it as above, restore the VM from the Proxmox backup (*Backup → Restore*, choosing storage `hdd1`), or, with only database dumps, create a new VM (§2 to §5) and restore the newest dump as in deployment.md §5. Make sure the old VM is not running anywhere (§1, step 1), or Telegram messages are sent twice.

## 2b. Alternative: an LXC container instead of a VM

An LXC container shares the host's kernel, so it needs less RAM and CPU and starts in seconds. Docker runs inside it. The price is weaker isolation and more Docker quirks (AppArmor, storage driver). This guide recommends the VM; use a container if the host is short of memory. Everything after §2 works the same unless this section says otherwise. This section has not been tested on the target server: check each result as written.

### Create the container

1. **Template:** *local (pve) → CT Templates → Templates*, download `debian-13-standard`.
2. **Create CT** (top right). Values that matter:

   | Tab | Setting |
   | --- | --- |
   | General | Hostname `mip`; **Unprivileged container** ticked; set a root password (needed once); tick **Start at boot** |
   | Template | The Debian 13 template |
   | Disks | Root disk 40 GB, or 60 to 100 GB on `hdd1` when the database does not fit on the SSD (§2a). The database lives inside this disk |
   | CPU | 2 cores |
   | Memory | 4096 MB, swap 512 MB |
   | Network | Bridge `vmbr0`, static IP or DHCP with a router reservation (as in §2, step 4) |

3. **Features:** after creating, open *CT → Options → Features*, tick **Nesting** and **keyctl**. Docker will not start without them. Equivalent on the host: `pct set <id> --features nesting=1,keyctl=1`.
4. Start the container and open its console. As root:

   ```bash
   apt update && apt install -y sudo git curl ca-certificates openssh-server unattended-upgrades
   adduser mip && usermod -aG sudo mip
   systemctl enable --now ssh
   ```

   Then continue with §3, with these changes.

### Changes to §3 and later

| In the VM guide | In the container |
| --- | --- |
| `qemu-guest-agent` | Skip. There is no guest agent |
| chrony ("Time sync") | Skip. The container uses the **host's** clock and cannot set its own. Run chrony on the Proxmox host (`chronyc tracking` there) and check the dashboard's clock line as before |
| `ufw` | May fail inside an unprivileged container. Use the container's own firewall (*CT → Firewall*) instead, or rely on the fact that every port in the compose files is bound to `127.0.0.1` (option A) |
| Proxmox backup (§8) | Works the same (*Datacenter → Backup*, snapshot mode on ZFS storage) |
| Everything else (§4 to §7, §9) | Unchanged. In option B use the container's IP |

### Check Docker's storage driver (ZFS)

On a ZFS pool the container's disk is a ZFS dataset. Docker's default `overlay2` does not always work on it inside an unprivileged container; Docker may then fall back to the very slow `vfs` driver, which copies every layer in full. After installing Docker (§3) run:

```bash
docker info | grep -i 'storage driver'
```

`overlay2` is what you want. If it says `vfs` (or Docker will not start), use one of the two fixes below; do this before the first start of the stack, because changing the driver hides existing images and volumes.

**Fix 1: `fuse-overlayfs`** (keeps all data in the container's disk, so Proxmox backups still cover it). On the host: `pct set <id> --features nesting=1,keyctl=1,fuse=1`, then restart the container. Inside it:

```bash
sudo apt install -y fuse-overlayfs
echo '{ "storage-driver": "fuse-overlayfs" }' | sudo tee /etc/docker/daemon.json
sudo systemctl restart docker
docker info | grep -i 'storage driver'     # fuse-overlayfs
```

**Fix 2: an ext4 volume for `/var/lib/docker`.** On the Proxmox host, create a ZFS volume, format it and mount it into the container (the container's root user is `100000` on the host):

```bash
zfs create -s -V 60G hdd1/docker-mip
mkfs.ext4 /dev/zvol/hdd1/docker-mip
mkdir -p /mnt/docker-mip
echo '/dev/zvol/hdd1/docker-mip /mnt/docker-mip ext4 defaults,noatime,nofail 0 2' >> /etc/fstab
mount /mnt/docker-mip && chown 100000:100000 /mnt/docker-mip
pct set <id> -mp0 /mnt/docker-mip,mp=/var/lib/docker,backup=0
```

**This volume is not part of the Proxmox backup of the container**, so the database would not be backed up that way. With Fix 2 the daily `pg_dump` cron job in §8 is mandatory, and the dumps must be copied off the pool.

### Known limits

- Redis may log a warning that `vm.overcommit_memory` is not set. The container cannot change it; set `vm.overcommit_memory=1` on the Proxmox host if you want the warning gone. It does not affect the platform, because Redis holds no persistent data here.
- A container cannot run a different kernel or its own kernel modules. Nothing in this project needs either.
- If Docker or Proxmox updates break the container (it starts, but containers fail with permission or AppArmor errors), restoring the container from the Proxmox backup, or switching to the VM in §2, is the fastest fix.

## 3. Prepare the VM

From the PC (PowerShell; OpenSSH is built into Windows):

```powershell
ssh-keygen -t ed25519
```

```powershell
type $env:USERPROFILE\.ssh\id_ed25519.pub | ssh mip@192.168.1.50 "mkdir -p ~/.ssh && cat >> ~/.ssh/authorized_keys"
```

Then log in with `ssh mip@192.168.1.50` and run:

```bash
# Key-only SSH logins
sudo sed -i 's/^#\?PasswordAuthentication .*/PasswordAuthentication no/' /etc/ssh/sshd_config
sudo systemctl restart ssh

# Firewall: SSH only (add 80/443 for option D, 8080 for option B)
sudo ufw allow OpenSSH && sudo ufw --force enable

# Automatic security updates
sudo dpkg-reconfigure -f noninteractive unattended-upgrades

# Docker Engine and the Compose plugin from Docker's repository
sudo install -m 0755 -d /etc/apt/keyrings
sudo curl -fsSL https://download.docker.com/linux/debian/gpg -o /etc/apt/keyrings/docker.asc
sudo chmod a+r /etc/apt/keyrings/docker.asc
echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/docker.asc] https://download.docker.com/linux/debian $(. /etc/os-release && echo "$VERSION_CODENAME") stable" \
  | sudo tee /etc/apt/sources.list.d/docker.list > /dev/null
sudo apt update
sudo apt install -y docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin
sudo usermod -aG docker mip
```

### Time sync (chrony)

Latency figures, the spread scanner's quote-age checks and the outcome tracker compare exchange timestamps with this machine's clock, so keep it within a few milliseconds. Debian's default `systemd-timesyncd` steps the clock coarsely; `chrony` slews it continuously and is the better choice here:

```bash
sudo apt install -y chrony          # replaces systemd-timesyncd
sudo systemctl enable --now chrony
chronyc tracking                    # "System time" should be well under 0.005 seconds
chronyc sources -v                  # at least one source marked '*'
```

If the VM drifts after host suspends, add `makestep 1 -1` to `/etc/chrony/chrony.conf` and `sudo systemctl restart chrony`. Inside a VM, also keep the Proxmox host itself synchronised (it runs chrony by default).

Check it in the dashboard: **Exchange connections** shows "Clock: this server is N ms behind/ahead of Bybit", measured once a minute from Bybit's public server-time endpoint (accurate to ± half the round trip). The target is under 50 ms; above that the line turns amber.

Log out and in again so the `docker` group applies, then check `docker compose version` (2.24 or later is needed).

Note: Docker publishes container ports past `ufw`. That is why every port in this project's compose files is bound to `127.0.0.1` unless you change it on purpose (§6.2).

## 4. Get the code onto the server

The repository already has a GitHub remote (`origin`). The simplest flow is PC → GitHub → server.

**On the PC** (whenever you want to deploy):

```powershell
git add -A
```

```powershell
git commit -m "Describe the change"
```

```powershell
git push origin main
```

`.env` is in `.gitignore` and never leaves the PC this way.

**On the server, once:** if the GitHub repository is private, give the server a read-only deploy key:

```bash
ssh-keygen -t ed25519 -f ~/.ssh/mip_deploy -N ""
cat ~/.ssh/mip_deploy.pub
```

Add that public key in GitHub under the repository's *Settings → Deploy keys* (leave "Allow write access" off), then:

```bash
cat >> ~/.ssh/config <<'EOF'
Host github-mip
  HostName github.com
  User git
  IdentityFile ~/.ssh/mip_deploy
EOF
git clone github-mip:<owner>/<repository>.git ~/mip
```

(For a public repository: `git clone https://github.com/<owner>/<repository>.git ~/mip`.)

**Without GitHub** you can push straight to the server over SSH instead:

```bash
# server, once
git init --bare ~/mip.git
```

```powershell
# PC, once; then deploy with: git push home main
git remote add home ssh://mip@192.168.1.50/home/mip/mip.git
```

```powershell
git push home main
```

```bash
# server, after the first push
git clone ~/mip.git ~/mip
```

## 5. Configure `.env` on the server

Copy the PC's `.env` as a starting point (it holds the Telegram tokens and topic IDs you already set up), from PowerShell in the repository folder:

```powershell
scp .env mip@192.168.1.50:/home/mip/mip/.env
```

Then on the server `chmod 600 ~/mip/.env` and edit it (`nano ~/mip/.env`):

| Variable | Server value |
| --- | --- |
| `NODE_ENV` | `production` |
| `LOG_PRETTY` | `false` |
| `POSTGRES_PASSWORD` | a new strong password, **before the first start** (`openssl rand -base64 24`); PostgreSQL stores it when the volume is created |
| `DATABASE_URL` | same password: `postgresql://mip:<password>@localhost:5433/mip` (used by `npm run verify` / `soak` on the host; containers build their own URL) |
| `DASHBOARD_PASSWORD` | 12+ characters |
| `SESSION_SECRET` | `openssl rand -base64 48` |
| `COOKIE_SECURE` | `false` for options A and B (plain HTTP); `true` for C; D forces it |
| `MEXC_REST_URL`, `MEXC_WS_URL` | empty (they were only for the WARP network on the PC) |
| `DOMAIN` | only for option D |

Everything else (Telegram, universe size, retention, terminal refresh rates) can stay as on the PC.

### Optional: bring the PC's data along

Without this the server starts empty: scanner settings return to their defaults and signal history starts over. To keep them, on the **PC** (PowerShell, stack running):

```powershell
docker compose exec -T postgres pg_dump -U mip -Fc --exclude-table-data=market_snapshots -f /tmp/mip.dump mip
```

```powershell
docker compose cp postgres:/tmp/mip.dump .\mip.dump
```

```powershell
scp .\mip.dump mip@192.168.1.50:/home/mip/mip/mip.dump
```

(The dump goes through a file inside the container because PowerShell 5.1 would corrupt binary output redirected with `>`.) Restore it on the server in §6 step 2. Per-minute snapshots are left out: they refill by themselves (the 4 h open-interest window works again after 4 h).

## 6. Start

### 6.1 First start (options A, B, C)

```bash
cd ~/mip
docker compose --profile app build
docker compose up -d postgres redis
docker compose --profile app run --rm migrate
```

Only if you copied a dump in §5:

```bash
docker compose exec -T postgres pg_restore -U mip -d mip --clean --if-exists < mip.dump && rm mip.dump
```

Then start everything:

```bash
docker compose --profile app up -d
docker compose ps        # api "healthy", migrate "exited (0)"
docker compose logs -f collector engine   # Ctrl+C to stop following
```

The first start builds the instrument universe (about 90 s without a CoinGecko key). All containers restart by themselves after a crash or a VM reboot (`restart: unless-stopped`).

### 6.2 Open the dashboard

**A. SSH tunnel.** On the PC:

```powershell
ssh -N -L 8080:127.0.0.1:8080 mip@192.168.1.50
```

and open `http://localhost:8080` while that window stays open.

**B. Home network.** Create `~/mip/docker-compose.override.yml` on the server (it is in `.gitignore`; Compose reads it automatically next to `docker-compose.yml`):

```yaml
services:
  web:
    ports: !override
      - '192.168.1.50:8080:80'
```

Then `sudo ufw allow from 192.168.1.0/24 to any port 8080 proto tcp`, `docker compose --profile app up -d web`, and open `http://192.168.1.50:8080` from any device at home. Do not forward this port on the router: it is plain HTTP.

**C. Tailscale** (remote access with HTTPS, no open ports). On the server:

```bash
curl -fsSL https://tailscale.com/install.sh | sh
sudo tailscale up
sudo tailscale serve --bg 8080
```

In the Tailscale admin console enable MagicDNS and HTTPS certificates. Install Tailscale on your PC or phone and open the `https://<vm-name>.<tailnet>.ts.net` address that `tailscale serve status` prints. Set `COOKIE_SECURE=true` in `.env` and recreate the API: `docker compose --profile app up -d api`. If the top bar shows **polling** instead of **live**, the proxy did not pass the original host name and the WebSocket is refused; the dashboard still works by polling.

**D. Public HTTPS.** Requirements: a domain whose DNS record points to your home IP (use a dynamic-DNS service if the IP changes), ports 80 and 443 forwarded from the router to `192.168.1.50`, and an ISP that gives you a public IPv4 address (with CGNAT, port forwarding cannot work; use option C). Then set `DOMAIN` in `.env`, `sudo ufw allow 80,443/tcp`, and start with both files as in [deployment.md](deployment.md):

```bash
docker compose -f docker-compose.yml -f docker-compose.prod.yml --profile app up -d --build
```

The login page is then on the public internet; consider limiting it to your IPs (deployment.md §8).

### 6.3 Check

1. Log in. The top bar shows **live** and three green process badges.
2. All seven exchanges reach `ok` within a minute or two (Exchange connections panel).
3. Each scanner window: `running`, Telegram `ok`.
4. Open **Terminal**: the chart, order book and trades fill in.
5. Optional, the read-only verification and the 24 h soak that are still pending (HANDOFF.md). They need Node.js 22 on the host:

   ```bash
   curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash - && sudo apt install -y nodejs tmux
   cd ~/mip && npm ci
   npm run verify
   tmux new -s soak 'npm run soak -- --minutes 1440'   # detach: Ctrl+B then D; summary in soak/
   ```

## 7. Updating

PC: commit and `git push origin main` (§4). Server:

```bash
cd ~/mip && git pull && docker compose --profile app up -d --build
```

(Option D: add `-f docker-compose.yml -f docker-compose.prod.yml`.) Migrations run before the app containers start. Restarts never re-send Telegram messages. Avoid restarting the collector while an exchange has banned the IP (deployment.md §6). After editing `.env`, recreate the affected service with `up -d <service>`; `restart` keeps the old environment.

## 8. Backups

- **Proxmox:** *Datacenter → Backup → Add*: a daily backup of the VM to a different disk, NAS or Proxmox Backup Server. Snapshot mode works with the VM running. This covers everything, `.env` included. **With an HDD mirror (§2a) it is still needed: a mirror does not protect against deletion or corruption, and the target must not be on the pool.**
- **Database dumps:** option D runs the `backup` service automatically. For options A–C add a daily dump with `crontab -e`:

  ```cron
  30 3 * * * cd /home/mip/mip && mkdir -p backups && docker compose exec -T postgres pg_dump -U mip -Fc --exclude-table-data=market_snapshots mip > backups/mip-$(date +\%F).dump && find backups -name 'mip-*.dump' -mtime +14 -delete
  ```

  Restore as in deployment.md §5. Copy backups off the VM's disk; a backup on the same disk does not survive a disk failure.

## 9. Troubleshooting

- **An exchange stays down:** run the check in §1 on the VM. `403` / `451`: the exchange refuses this IP or country. `418` from Binance: an IP ban; the collector waits for it to end on its own.
- **`docker compose` says `!override` is unknown:** Compose is older than 2.24; install it from Docker's repository as in §3, not from Debian's `docker.io` package.
- **The dashboard opens but stays on "Loading…" or logs out at once:** with `COOKIE_SECURE=true` the browser only keeps the session over HTTPS; use `false` for options A and B.
- **Telegram messages arrive twice:** the PC's stack is still running (§1).
- **Times look off:** `timedatectl` on the VM must show a synchronised clock.
