# Two-host deployment on Oracle Always Free (E2.1.Micro)

Since 2026-11-28, `https://bmusic.ftwegc.com` runs on two Oracle Cloud
E2.1.Micro instances (1 GiB RAM, 1/8 OCPU, x86_64) in the same VCN subnet. A
single instance cannot hold the measured peak (App ~226 MiB + kernel ~576 MiB
while Chrome runs) next to the OS and Docker, so the App and kernel are split:

| Host | Private IP | Runs | Directory |
| --- | --- | --- | --- |
| app host | 10.0.0.124 | App + Caddy (80/443, automatic HTTPS) | `/opt/bmusic` |
| kernel host | 10.0.0.66 | kernel (FastAPI + Chrome) | `/opt/bmusic-kernel` |

The App calls the kernel at `http://10.0.0.66:18100` over the private network.
The kernel port is published on the private address only, and
`bmusic-kernel-firewall.service` filters `DOCKER-USER` so only the app host may
reach it (the public IP is 1:1 NAT to the private one, so binding alone is not
enough). The VCN security list must allow 80/443 to the app host and TCP 18100
from the app host to the kernel host.

No priority guard is needed here: each host is dedicated. Memory limits are set
from measurements (App 288 MiB; kernel 640 MiB RAM + swap up to 1.5 GiB, using
the instance's 2.5 GiB swap rather than OOM-killing during Chrome peaks).

## Files

- `app/compose.yml`, `app/Caddyfile`, `app/release.env.example` → app host `/opt/bmusic`
- `kernel/compose.yml`, `kernel/bmusic-kernel-firewall.service`, `kernel/release.env.example` → kernel host `/opt/bmusic-kernel`

Data directories are not in Git: `data/app` (App SQLite, owned by uid 10001)
on the app host and `data/kernel` (kernel SQLite, login profile, artifacts) on
the kernel host. Copy them with `tar --numeric-owner`.

## Install

Images are built locally (`docker build` in `bili-music-app/` and `kernel/`)
and transferred with `docker save | ssh host 'docker load'`; the hosts never
build. Kernel host:

```sh
cd /opt/bmusic-kernel
cp release.env.example .env
sudo cp bmusic-kernel-firewall.service /etc/systemd/system/
sudo systemctl daemon-reload && sudo systemctl enable --now bmusic-kernel-firewall
sudo docker compose up -d --wait
```

App host (start Caddy only after DNS points here, to avoid failed ACME orders):

```sh
cd /opt/bmusic
cp release.env.example .env
sudo docker compose up -d --wait app
sudo docker compose up -d caddy
```

## Update the App

```sh
docker save bmusic-app:<tag> | gzip -1 | ssh <app-host> 'gunzip | sudo docker load'
# on the app host
cd /opt/bmusic && sudo cp .env .env.bak-<old-tag>
sudo tar czf data-app-backup-$(date +%Y%m%d-%H%M).tgz data/app
echo BMUSIC_RELEASE=<tag> | sudo tee .env && sudo docker compose up -d --no-deps --wait app
```

Roll back by restoring the previous `.env` and running the same `up` command.

## Measured on 2026-11-28

App idle 127–137 MiB (peak 165 MiB), Caddy ~60 MiB, kernel idle ~100–160 MiB
with a 352–373 MiB peak during extraction; no OOM kills. A new Bilibili
extraction from the Oracle IP completed in about 15 seconds.
