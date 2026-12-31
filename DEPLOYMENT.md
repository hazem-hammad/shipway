# Deploying Shipway

This is the one document to follow to get Shipway running on a server, end to end: what to prepare, the exact commands, the first-run wizard, updating, backups, and troubleshooting. If you only read one file before running the installer, read this one.

## What Shipway needs

**A dedicated Ubuntu 24.04 LTS server**, root access, nothing else important running on it. The installer is idempotent (safe to re-run), but it is not meant to share a box with an unrelated nginx/PHP/MySQL setup: it installs and manages system-wide nginx vhosts, php-fpm pools, and a sudoers policy.

**Sizing.** There's no hard minimum enforced beyond a disk-space safety check (the installer refuses to start with less than 2GB free on `/`, since PHP 8.1 through 8.4, MySQL, PostgreSQL, three Node runtimes, and the Shipway build alone can exceed that). For actually running a handful of client projects day to day, a practical baseline is:

| Resource | Minimum to consider |
|---|---|
| vCPU | 2 |
| RAM | 4 GB |
| Disk | 40 GB SSD |

Scale disk and RAM up with the number and size of projects you deploy; each release is a full copy of the built app, and the last 5 releases per project are kept for instant rollback.

**A domain managed at Cloudflare.** Shipway issues one wildcard TLS certificate for `*.<base-domain>` via Let's Encrypt DNS-01, and manages DNS records for every project subdomain through the Cloudflare API. It does not support other DNS providers.

**A Cloudflare API token** with exactly these permissions, scoped to that one zone:

- **Zone / Zone / Read**
- **Zone / DNS / Edit**

Cloudflare's dashboard "Edit zone DNS" template (My Profile > API Tokens > Create Token) already bundles both, so pick that template, restrict "Zone Resources" to the one zone, and you're done. You'll use this same token twice: once when the installer runs (to create its own two DNS records and issue the certificate), and again in the first-run wizard (stored this time, so Shipway can manage every new project's subdomain record going forward).

**DNS records to create before you run the installer.** Add these two `A` records at Cloudflare first, both set to **DNS only** (grey cloud, not proxied, matching how Shipway creates its own records):

| Type | Name | Value | Proxy status |
|---|---|---|---|
| A | `*` (i.e. `*.<base-domain>`) | your server's public IP | DNS only |
| A | `@` (i.e. `<base-domain>` itself) | your server's public IP | DNS only |

Every future project's `<slug>.<base-domain>` actually gets its own explicit `A` record — Shipway creates it through the Cloudflare API the moment you create the project (see "Creating the first project" below), and provisioning fails outright if that call fails, so a project's subdomain is never silently relying on the wildcard to resolve. What the wildcard record here is actually for: the installer's own preflight (`check_dns_resolution`) probes a throwaway `*.<base-domain>` hostname to confirm wildcard DNS is wired up correctly at Cloudflare before it touches the system, and warns (rather than fails) if it isn't yet. The apex record isn't served by anything Shipway installs today, but the installer checks that both resolve correctly before touching the system and will ask you to confirm if they don't, so create both to avoid that prompt. Cloudflare's own DNS propagates in seconds to a couple of minutes; give it a minute after creating these before running the installer.

Shipway creates two more records itself during install, under the same zone: `ship.<base-domain>` (the dashboard) and `mail.<base-domain>` (the Mailpit web UI). You don't need to create those.

For this install specifically: base domain is `intcore.dev`, so the dashboard comes up at `ship.intcore.dev`, matching the subdomain already reserved for it.

**An email address** for Let's Encrypt expiry/renewal notices (the ACME account email). Certbot's own timer renews the certificate automatically; this address only matters if renewal ever fails.

**The server's public IP address.** Same one you used in the DNS records above.

## Cloning and running the installer

SSH into the fresh server as a user who can `sudo`, then:

```bash
git clone <this repo's URL> shipway
cd shipway
sudo ./setup/install.sh
```

That's the entire command sequence. Nothing else needs to be installed first; the script brings in everything itself (nginx, PHP, MySQL, PostgreSQL, Redis, Node, Mailpit, certbot).

### What it asks

Four questions, in this order:

1. **Base domain** (e.g. `intcore.dev`). Just the domain, no `https://`, no trailing dot, no subdomain. This must be the exact zone name in Cloudflare, not a subdomain of it.
2. **Server public IP**. The same IP you pointed the DNS records at.
3. **Cloudflare API token**. The one scoped to Zone:Read + DNS:Edit from above. Input is hidden while you type it.
4. **ACME/Let's Encrypt contact email**. A real, monitored inbox.

Before it asks anything, the installer runs a preflight check: confirms it's root, warns (but continues) if the OS isn't exactly Ubuntu 24.04, checks free disk space, checks ports 80/443 are free, and checks outbound DNS/HTTPS reachability. Right after you answer the four questions, it verifies the Cloudflare token can see the zone, and checks whether the DNS records above have actually propagated, if they haven't, it prints what it found and asks `Continue anyway? [y/N]`. Everything up to and including the Cloudflare check happens before a single package is installed, so a wrong token or a typo'd domain fails immediately instead of after twenty minutes of setup.

### How long it takes, and what it installs

Typically **10 to 20 minutes**, mostly apt package installs and the Shipway build; it depends on the server's network speed and specs. In order, it:

1. Installs nginx, PHP 8.1 through 8.4 (via the `ondrej/php` PPA, with the extensions Laravel apps typically need) plus Composer.
2. Installs MySQL, PostgreSQL, and Redis, and sets a random Redis password.
3. Installs Node 18, 20, and 22 side by side under `/opt/node/<version>`, verifying each download's checksum against the official `SHASUMS256.txt` first.
4. Installs Mailpit (the shared catch-all SMTP inbox) as its own systemd service, and protects its web UI with HTTP basic auth (random password, printed in the final summary).
5. Installs the two database consoles, both served under paths on the dashboard host so the Shipway session is what gates them: phpMyAdmin at `ship.<base-domain>/db/phpmyadmin` (extracted from a tarball checksummed against a pinned sha256) and pgAdmin 4 at `ship.<base-domain>/db/pgadmin`, running as its own `pgadmin.service` behind gunicorn. Both are wired to sign you in as the Shipway user you already are — see **Managing a database's contents** below. pgAdmin also keeps a login of its own for direct use; its admin credentials are printed in the final summary.
6. Installs certbot and requests one wildcard certificate for `*.<base-domain>` and `<base-domain>` via Cloudflare DNS-01. This does not need ports 80/443 open to the world, since it's a DNS challenge, not an HTTP one.
7. Creates the `deployer` system user, its directories, the `shipway-sysops` root helper, and a sudoers policy that lets `deployer` run exactly the handful of commands Shipway needs (reload nginx/php-fpm, manage its own `shipway-*` systemd units) and nothing else. Also installs and enables the `cron` service, since project cron schedules (Projects > a project > Cron) are written with the bare `crontab` command.
8. Creates a `shipway_admin` MySQL user and Postgres role with random passwords.
9. Builds Shipway itself into `/opt/shipway` and starts it as `shipway.service`.
10. Renders the nginx vhosts for the dashboard and Mailpit's web UI, and reloads nginx.
11. Creates the `ship.` and `mail.` DNS `A` records at Cloudflare.
12. Runs a postflight check: confirms shipway, nginx, mysql, postgresql, redis-server, and mailpit are all active, then polls `https://ship.<base-domain>/api/health` (up to a minute) before printing a final summary with the dashboard URL, the Mailpit and database-console credentials, and where everything lives on disk.

Re-running `install.sh` is safe: every step checks whether its work is already done before repeating it, generated passwords are cached in `/root/.shipway-install-secrets` so a re-run never rotates a credential something already depends on, and DNS records are looked up before being created so nothing gets duplicated. The one case that needs a deliberate decision instead of a silent one: if `/root/.shipway-install-secrets` itself is lost on a server that's already live, the installer refuses to guess — see "Lost `/root/.shipway-install-secrets` on an already-live server" under Troubleshooting.

## First-run setup wizard

Open `https://ship.<base-domain>`. Shipway walks you through four steps:

**1. Admin account.** Name, email, password. This becomes the account owner. There's no separate registration page after this; the wizard only runs once, before any user exists.

**2. Server settings.** `base_domain`, `server_ip`, and the ACME email are already filled in, the installer wrote them into a one-time `bootstrap.json` file that Shipway imports on its first boot and then deletes. Confirm or adjust them here.

**3. Cloudflare.** Paste the same API token and this zone's ID (Cloudflare dashboard, right sidebar of the zone's overview page). The installer only used the token transiently to create its own two records and the certificate; Shipway needs it again, stored this time, to manage every new project's subdomain going forward. This step tests the connection live before letting you continue.

**4. GitHub App.** Click through GitHub's App Manifest flow, a button here redirects to GitHub with a pre-filled manifest (`contents:read` + `metadata:read` permissions, the `push` webhook event, webhook URL already pointed at `https://ship.<base-domain>/api/webhooks/github`). GitHub redirects back with a code Shipway exchanges automatically for the app ID, private key, and webhook secret. A manual paste-the-fields fallback is on the same page if you'd rather create the App yourself. This step can be skipped and configured later from Settings if you'd rather deploy your first project from a plain Git URL instead of GitHub.

Once the App is created, go to GitHub and **install it** on your org (or just the specific repos you want Shipway to deploy) from the App's own "Install App" page. Come back to Shipway's GitHub settings and resolve the installation; from then on, **Projects > New** lists that installation's repositories.

## Creating the first project

**Projects > New.** Pick a repository (from the GitHub App's installation) or paste a Git URL for a repo outside GitHub, a branch, and a runtime (PHP, Node, Next.js, Python, or static). Shipway shows the exact `A` record it's about to create for the project's subdomain, checks the Cloudflare connection live, and confirms the result before landing you on the first deploy. From there, pushing to that branch triggers a deploy automatically (if using the GitHub App); a Git-URL project deploys on demand from the dashboard.

**A Python project** starts from its own packages: the install command makes `.venv` in the release, and the build, the app, its workers and the terminal all use it. For Django:

- Install `requirements-prod.txt` in place of `requirements.txt` if that is where `gunicorn` is.
- In the start command, replace `config` with the folder that holds `wsgi.py`. The app must listen on `$PORT`.
- Keep `media` in the persistent folders: uploads survive a deploy, and nginx serves them at `/media/`, which Django itself does not do outside of debug mode.
- Use a database of the server. An SQLite file inside the release is replaced by the next deploy.
- A server installed before Python support needs `apt-get install -y python3-venv python3-dev pkg-config default-libmysqlclient-dev libpq-dev` once, to build the MySQL and PostgreSQL packages.

## Domains

The domain given to the installer is the **main domain**: the dashboard is at `ship.<main domain>`, and it cannot be changed while projects use it.

**Another base domain** (Settings > Domains). The domain must be on Cloudflare. If the main Cloudflare token cannot reach it, give a token that can (Zone:Read and DNS:Edit on that zone). Shipway gets a certificate for `<domain>` and `*.<domain>`; the domain can be chosen for projects once it says "Working". Removing one is refused while projects are on it.

**An address with dots** (`klk.staging` on `intcore.dev`). A wildcard certificate covers one label, so `*.intcore.dev` is no use for `klk.staging.intcore.dev`. When an admin asks for such an address, on a project's Domains tab or in New Project, Shipway adds `staging.intcore.dev` as a base domain by itself, with the Cloudflare access of the domain it is under, and gets `*.staging.intcore.dev` for it. The project stays where it is until the certificate is there, then moves. A failure is shown on the Domains tab with a Retry.

- An address has at most three parts, and the names Shipway keeps on the main domain (`ship`, `mail`, `www`, `api` and a few more) are refused, with everything under them.
- Every new parent takes one certificate, and Let's Encrypt gives 50 new ones a week for a registered domain. Use a few parents (`staging`, `qa`), not one per project.
- The parent stays in Settings > Domains after its last project leaves, ready for the next. Remove it there.
- Records are made DNS-only. Leave them so: Cloudflare's free certificate also covers one label, and a proxied `klk.staging` would not open.
- Once a record exists under `staging.intcore.dev`, a `*.intcore.dev` wildcard record no longer answers for `staging.intcore.dev` itself. Shipway makes a record for each project, so this matters only for a name you use without one.

**A project's own domain** (the project's Domains tab). When its zone is on a Cloudflare account Shipway can reach, the `A` record is made for you. Otherwise add an `A` record with this server's IP at the domain's own DNS provider, then press Retry. The certificate is checked over HTTP, so port 80 must be open and the domain must already point here. A record that points somewhere else is never overwritten.

Certificates are renewed by certbot's own timer. The Domains pages warn when one is close to its end date.

## Deploy hook

A project's Settings > Deploys > Deploy hook makes a secret address. A `POST` to it deploys the project's branch:

```bash
curl -X POST https://ship.<main domain>/api/webhooks/deploy/<secret>
```

The address is shown once. Making a new one stops the old one. Anyone who has it can start a deploy, and nothing else.

## Updating

Which script you use depends on how the host was installed, because the two cases differ in whether `/opt/shipway` is a git clone at all.

**Installed from a git remote** (`SHIPWAY_REPO_URL`):

```bash
sudo /opt/shipway/setup/update.sh
```

Pulls the latest commit as `deployer`, rebuilds (`npm ci && npm run build`), and restarts `shipway.service`.

**Installed from a local checkout** (the installer was run from a clone on the box, so `/opt/shipway` is an rsync of it and has no `.git`): update from that checkout instead.

```bash
sudo ./setup/deploy-local.sh            # sync, build, restart if needed, verify
sudo ./setup/deploy-local.sh --check    # show what would change, touch nothing
```

`update.sh` refuses in this case rather than failing halfway through a `git pull` that was never going to work.

`deploy-local.sh` finishes by fetching the live site over HTTPS and comparing the fingerprinted bundle it serves against the one just built, so "deployed" means the site is actually serving this source — a sync that silently didn't take is reported as a failure. It restarts the service only when the compiled server actually differs from the build the running process was started with (a fingerprint recorded at each restart, not a guess from which files rsync moved) — so a tree that was synced by some other means and never restarted is caught, while a rebuild that produces identical output doesn't cause a pointless restart. A web-only change needs no restart at all, because static files are read from disk per request. When it does restart, it stops the service and backs up `shipway.db` **with its `-wal` and `-shm` files** first — in WAL mode the `.db` alone can be nearly empty, so copying just that file yields a backup that looks fine and restores nothing. It also installs the pgAdmin helper scripts when they differ from the checkout, and reports (without installing) drift in the other root-owned files — see [Troubleshooting](#troubleshooting) for why those two are treated differently.

### The root helper

Domains, certificates and process controls run through `/usr/local/bin/shipway-sysops`, which is owned by root. Neither script replaces it silently. When it has changed, both say so: read the difference, then install the new one.

```bash
diff /usr/local/bin/shipway-sysops /opt/shipway/setup/shipway-sysops
sudo install -m 0755 -o root -g root /opt/shipway/setup/shipway-sysops /usr/local/bin/shipway-sysops
```

Until then, everything that worked before keeps working. Adding a domain, running a command in the terminal and building a preview say that the root helper is older than this version of Shipway, and do nothing.

After installing a helper that has the `project-run` command, check on the server itself that it closes a command off from everything but its project. Use the slug of any project deployed there; the script changes nothing:

```bash
sudo -u deployer bash /opt/shipway/setup/check-project-run.sh <project-slug>
```

Every line must say `ok`. If one says `FAIL`, leave the terminal and the previews off.

### An existing server getting backups, alerts, previews and the terminal

1. Run `update.sh` (or `deploy-local.sh`) as above. The database gets its new tables by itself.
2. Install the root helper and run the check, as above. The sudo rules do not change for these features, and there is no new package or permanent unit: a command of the terminal or of a preview's build is a transient `shipway-run-<slug>-<id>.service` that systemd removes when it ends.
3. For previews, give the GitHub App what it did not ask for when it was made: in GitHub, the App's settings > Permissions & events > Repository permissions > **Pull requests: Read-only**, and subscribe to the **Pull request** event. Then accept the new permission on each installation. An App made by this version has both already.
4. The terminal is off until an admin turns it on, on a project's Terminal page (under Logs) or in Settings > Instance, and previews until an admin turns them on in a project.

### An existing server getting PHP 7.4

Only `install.sh` installs PHP and the sudo rules, so on an existing server do it by hand, before updating:

```bash
sudo apt-get update
sudo apt-get install -y php7.4-{fpm,cli,mysql,pgsql,sqlite3,redis,mbstring,xml,curl,zip,gd,bcmath,intl,imagick} php{8.1,8.2,8.3,8.4}-imagick
sudo install -d -m 0755 /opt/php/7.4/bin
sudo ln -sf /usr/bin/php7.4 /opt/php/7.4/bin/php
sudo cp /etc/php/8.3/fpm/conf.d/99-shipway.ini /etc/php/7.4/fpm/conf.d/99-shipway.ini
sudo systemctl enable --now php7.4-fpm
sudo systemctl restart php7.4-fpm
```

After the update, install the sudo rules, which let Shipway reload it:

```bash
sudo visudo -cf /opt/shipway/setup/sudoers.d-shipway
sudo install -m 0440 -o root -g root /opt/shipway/setup/sudoers.d-shipway /etc/sudoers.d/shipway-sysops
```

A server without PHP 7.4 shows it as a service that is down.

Database migrations run automatically the next time the process starts, there is no separate migrate step.

### If a change doesn't show up in the browser

The dashboard's `index.html` is served `no-cache` and every fingerprinted asset under `assets/` is served `immutable` (`server/src/app.ts`, pinned by tests in `server/test/spa-fallback.test.ts`). That combination is what makes a deploy appear on the next reload: the one file whose name never changes is always revalidated, and the files that never change under one name are never re-fetched. If a page still looks stale after a deploy that verified, reload once — and if that fixes it, the headers regressed and the tests above should have caught it.

## Where everything lives

| Path | What |
|---|---|
| `/opt/shipway` | The Shipway tool itself (this repo, built) |
| `/var/lib/shipway/shipway.db` | Shipway's own SQLite database |
| `/var/lib/shipway/secret.key` | Encryption key for env vars/secrets at rest (mode 0600) |
| `/var/lib/shipway/session.key` | Session cookie signing/encryption key |
| `/var/lib/shipway/backups/` | Database backups, one folder per database (mode 0700, no web server reaches it) |
| `/var/deploy/apps/<slug>/` | One project's releases: `repo/` (bare git mirror), `releases/<timestamp>/`, `shared/` (persists across releases, including `.env`), `current` (symlink to the live release) |
| `/var/deploy/logs/<slug>/<deployment-id>.log` | Per-deploy build/activate logs |
| `/opt/node/<18\|20\|22>/bin/node` | Node runtimes, one directory per major version |
| `/var/deploy/apps/<slug>/current/.venv` | A Python project's packages, one set per release, made with the server's own `python3` |
| `/opt/php/<7.4\|8.1\|8.2\|8.3\|8.4>/bin/php` | Version-pinned PHP shims used by project build/deploy scripts |
| `/etc/nginx/sites-available/shipway-*.conf`, `sites-enabled/` | Project (and the dashboard/Mailpit) vhosts |
| `/etc/systemd/system/shipway-*.service` | Per-project app/worker units |
| `/var/deploy/apps/<slug>-pr-<number>/` | The preview of a pull request, removed when it closes |
| `/etc/systemd/system/shipway.service` | Shipway itself |
| `/opt/phpmyadmin/` | phpMyAdmin, the MySQL console served at `ship.<base-domain>/db/phpmyadmin` |
| `/opt/shipway-db-signon/signon.php` | The shim behind `ship.<base-domain>/db/signon.php` that opens phpMyAdmin already signed in to one database |
| `/opt/pgadmin/venv/`, `/var/lib/pgadmin/` | pgAdmin 4's venv and its config database, served at `ship.<base-domain>/db/pgadmin` |
| `/opt/pgadmin/sync-servers.py` | Registers Shipway's Postgres databases as pgAdmin connections; run by the root helper on every create/drop |
| `/etc/nginx/shipway-auth/` | Per-project HTTP basic-auth files (Mailpit's lives at `/etc/nginx/shipway-mailpit.htpasswd`) |
| `/usr/local/bin/shipway-sysops` | The whitelisted root helper the `deployer` user's sudo rules allow |
| `/etc/letsencrypt/live/<base-domain>/` | The main domain's wildcard certificate |
| `/root/.secrets/shipway-certs/` | Which certificates Shipway made for other domains, and the Cloudflare tokens that renew them |
| `/root/.shipway-install-secrets` | Cached install-time secrets (MySQL/Postgres/Redis/Mailpit passwords), root-only |

## Backing up

Four things matter. Back them all up together, they reference each other (encrypted values in the database are only readable with the matching key):

1. **`/var/lib/shipway/shipway.db`**, the SQLite database: users, projects, deployment history, audit log, encrypted env vars and SMTP config.
2. **`/var/lib/shipway/secret.key`**, the encryption key for everything encrypted in that database. Without it, the encrypted env vars and SMTP passwords stored in the database are unrecoverable.
3. **`/var/lib/shipway/session.key`**, the session cookie signing/encryption key. Restoring `shipway.db` without the matching `session.key` doesn't lose any data, but it silently invalidates every existing login session (everyone gets signed out).
4. **`/var/deploy/apps/<slug>/shared/`** for each project, this is what persists across releases: `.env` files, uploaded files, anything a project's `sharedPaths` config points at.

A simple approach that covers all four:

```bash
sudo tar -czf shipway-backup-$(date +%Y%m%d).tar.gz \
  /var/lib/shipway/shipway.db \
  /var/lib/shipway/secret.key \
  /var/lib/shipway/session.key \
  /var/deploy/apps/*/shared
```

Copy that archive off the server. `shipway.db` is a live SQLite database under WAL mode; stopping `shipway.service` first (`sudo systemctl stop shipway`) gives you a guaranteed-consistent snapshot, though a live copy is normally fine too since better-sqlite3's WAL checkpoints are frequent.

Shipway does not schedule this archive itself: cron the command above, or point your existing backup tooling at those same paths.

**The databases of the projects** are backed up by Shipway: a project > Data > Backups sets how often and how many to keep, makes one now, and downloads, restores or deletes one. A restore first makes a backup of the database as it is, and puts that one back if the restore fails. The files are in `/var/lib/shipway/backups/`, on the same disk as the databases, so copy that folder off the server too. MySQL events are not in them.

**Also worth backing up separately: `/root/.shipway-install-secrets`.** It isn't needed to restore Shipway itself — the same MySQL/Postgres/Redis/Mailpit credentials it caches also end up in Shipway's own settings once `bootstrap.json` is imported on first boot — but losing it on a server that's already live changes what a future `install.sh` re-run can safely do: with the file missing, the installer can no longer tell whether `shipway_admin`'s live MySQL/Postgres password matches what Shipway has stored, so it refuses to guess (see "Lost `/root/.shipway-install-secrets` on an already-live server" below) instead of silently rotating into a broken state. Keep a copy and that scenario never comes up. It's plaintext root-only (mode 0600) credentials, so store the copy at least as carefully as you'd store the rest of this backup (encrypted at rest off-server).

## Troubleshooting

**A project's site is down, or a deploy failed to activate.**
Check the deploy's log first, either in the dashboard (Project > Deployments > that deploy) or directly at `/var/deploy/logs/<slug>/<deployment-id>.log`. A failed deploy never leaves a working site broken: failures before activation are discarded, failures after activation can be rolled back from the same screen.

**A domain says "Needs attention".**
Its page shows the reason. The usual ones: its DNS record does not point at this server yet (new records can take a few minutes), the record is proxied through Cloudflare, port 80 is closed, or Let's Encrypt's weekly limit was reached. Fix it and press Retry; the project keeps working on its other addresses meanwhile.

**A domain is "longer than nginx on this server accepts".**
Servers installed before this version keep nginx's default, 46 characters. Allow longer names once, then press Retry:
```bash
echo 'server_names_hash_bucket_size 128;' | sudo tee /etc/nginx/conf.d/shipway-names.conf && sudo nginx -t && sudo systemctl reload nginx
```

**The Logs tab says a web server log cannot be read.**
Shipway runs as `deployer`, which may not be allowed to read `/var/log/nginx`. Add it to the group that owns those files (`sudo usermod -aG adm deployer`), then restart Shipway.

**nginx won't reload, or a new project's vhost didn't take effect.**
```bash
sudo nginx -t
```
This shows the exact config error. Shipway runs this same check itself before ever reloading nginx, so a broken vhost is rejected (and rolled back) rather than taking the whole server offline.

**Shipway itself won't start, or the dashboard is unreachable.**
```bash
sudo systemctl status shipway
sudo journalctl -u shipway -n 200
```
Also check `sudo systemctl status nginx` and, from the server itself, `curl -v http://127.0.0.1:8090/api/health` (Shipway only listens on localhost; nginx terminates TLS and proxies to it).

**A worker keeps restarting, or its output isn't what you expect.**
Worker logs go through the systemd journal like any other unit: `sudo journalctl -u shipway-worker-<slug>-<name>@1 -n 200`, or use the log tail in the dashboard's Workers tab.

**Certificate renewal.**
Certbot's systemd timer handles renewal on its own; `/etc/letsencrypt/renewal-hooks/deploy/reload-nginx.sh` reloads nginx automatically after a successful renewal. To test the renewal path without waiting for the real expiry window:
```bash
sudo certbot renew --dry-run
```

**Using an external database server (RDS and friends).**
Databases > **Connections** lists every server a database can be created on. The two engines on this host are always there (the installer configured them and they aren't editable); **Add connection** registers another one — name, engine, host, port, an admin user that can create databases and roles, and TLS, which most managed instances require. **Test connection** tries the credentials on the spot, and saving tries them again, so a typo fails here rather than during a deploy. The admin password is stored encrypted with the same key as every other secret and is never shown again.

From then on, Databases > **New database** and Projects > New both ask which connection to use before anything else, and a database created on an external connection gets `DB_HOST`/`DB_PORT` pointed at that server in the project's env. The **Manage** console link only appears for databases on this host, since phpMyAdmin and pgAdmin are installed here and configured against these engines. Removing a connection only makes Shipway forget how to reach that server — nothing on the remote server is touched — and is refused while Shipway still has databases on it.

**PHP file permissions.**
Deploys run as `deployer`, but nginx serves PHP through php-fpm as `www-data`, so an app that writes at runtime (Laravel's `storage/`, above all) needs both users to have access. After the build and before the release goes live, Shipway grants `www-data` **and** `deployer` read/write on every shared path and on the release's `bootstrap/cache`, using POSIX ACLs with `default:` entries so files created later — by `www-data` at runtime, or by `deployer` on the next deploy — stay accessible to the other. It shows up in the deploy log as the `permissions` stage. If `setfacl` fails the deploy still goes out, with a warning in that log; an app that turns out to need it will otherwise fail its first request with `Failed to open stream: Permission denied`.

The `deployer` half matters as much as the `www-data` half, and for a less obvious reason: the project's own queue workers and cron entries run as `deployer`, while `storage/logs/laravel.log` is typically created by the first *web* request, as `www-data:www-data` under php-fpm's `022` umask. Directory ownership grants nothing over a file inside it, so without an ACL entry the workers cannot append to that log — `artisan queue:work` dies on its first log line, restarts, and dies again, forever.

A deploy can only set an ACL on a file it owns, so it cannot repair such a file that already exists. `sudo /opt/shipway/setup/repair-app-acls.sh` does, as root, for every PHP project on the host; `update.sh` and `deploy-local.sh` both run it, so an ordinary update repairs the host. It is idempotent (`setfacl` skips a file whose ACL already says what it is being asked to say) and touches only directories a PHP deploy has already granted `www-data` — a node or static project's shared directory is left alone.

**Managing a database's contents.**
Databases > that database > **Manage** opens the console for that database's engine, signed in as you. Both consoles sit on the dashboard host behind the Shipway session, so there is no second browser prompt to get in — and no database password to type either.

For **MySQL**, the link goes to `ship.<base-domain>/db/signon.php?id=<database>`, a small shim that reads that database's credentials back from Shipway's own API using your session cookie and hands them to phpMyAdmin's signon authentication. You land on the database's table list, connected as that database's own user, so what you can reach is bounded by that account's grants exactly as before. Opening `ship.<base-domain>/db/phpmyadmin/` directly still shows the ordinary login form for any other MySQL account.

For **Postgres**, the link goes to `ship.<base-domain>/db/pgadmin/`. pgAdmin signs you in from the user nginx passes it (no pgAdmin password), and the server for each of Shipway's Postgres databases is already registered under a **Shipway** group in its browser tree, restricted to that one database and connecting through a passfile — so it opens without asking for anything. pgAdmin has no way to be sent to a specific database by URL, which is why this stops one click short of the MySQL experience. That registration is rebuilt whenever a database is created or dropped, whenever a user is added, and on every Shipway restart. pgAdmin's own login (the admin account from the install summary, re-readable in `/root/.shipway-install-secrets`) still works for reaching it directly.

pgAdmin's server list is also where **per-project access** reaches the console: a member scoped to specific projects (Settings > Team) gets only their own Postgres databases registered, rather than every database on the host with its password already in a passfile. That narrowing is applied by `/opt/pgadmin/sync-servers.py`, so it needs that script to be current — see below.

Because these consoles are host-side wiring rather than application code, most of a change to them is not picked up by `update.sh` or `deploy-local.sh`. Reapply it with `sudo /opt/shipway/setup/install.sh --consoles-only`, which redoes exactly that wiring (both consoles' config, the shim, the root helper, the dashboard vhost) and nothing else — no apt, no certbot, no DNS.

The two exceptions are `/opt/pgadmin/sync-servers.py` and `/opt/pgadmin/set-password.py`, which `deploy-local.sh` now installs itself when they differ from the checkout, restarting the service afterwards so the boot-time sync re-registers every account against the new script. They are singled out because server code can depend on a newer helper: shipping the server half of a change and leaving the old script in place produces no error anywhere, just behaviour that silently doesn't happen. Every other root-owned file (`shipway-sysops`, `shipway.service`, the signon shim, the nginx templates) is only ever published by `install.sh` — `deploy-local.sh` reports drift in them and refuses to install them, because each needs something more than a copy (a matching sudoers whitelist, a daemon-reload, per-project rendering).

**Database credentials.**
Reveal a project's database credentials from the dashboard (Databases > that database > reveal). The `shipway_admin` MySQL/Postgres credentials the installer created live only in Shipway's settings after the one-time bootstrap import; they are not written anywhere else on disk (the file the installer wrote them to, `bootstrap.json`, is deleted right after Shipway imports it on first boot) — except the install-time cache at `/root/.shipway-install-secrets`, which `install.sh` itself reads on every re-run (see below).

**Lost `/root/.shipway-install-secrets` on an already-live server.**
This file is a plaintext cache of the passwords `install.sh` generated (MySQL/Postgres/Redis/Mailpit admin credentials). If it's lost or replaced on a server that already has a working `shipway_admin` MySQL user / Postgres role, do **not** just re-run `install.sh` and hope: `provision_mysql_admin`/`provision_postgres_admin` in `setup/install.sh` detect exactly this — the account/role already exists, but the secrets file has no password cached for it — and refuse to guess by default, `die()`-ing with the two options below instead. The reason this needs a deliberate choice rather than the installer just doing the obvious thing: minting a brand-new random password is exactly right for a fresh install (nothing depends on the old one yet), but wrong here, because Shipway is already relying on the specific password it has stored in its own settings to connect as `shipway_admin` — pushing a different one live with `ALTER USER`/`ALTER ROLE` (which the installer always did unconditionally, on every re-run, before this fix) would silently break that connection, since Shipway's stored `mysql_admin_url`/`postgres_admin_url` settings are only ever filled in when unset, never overwritten, by default.

*Option A — recover the real password without rotating anything (preferred).* Shipway already has the live, working password in its own settings table (plain JSON text, not encrypted — unlike env vars/SMTP passwords). Read it directly with the `better-sqlite3` dependency already vendored under `/opt/shipway/server/node_modules` (no new packages needed):

```bash
sudo /opt/node/22/bin/node -e "
const Database = require('/opt/shipway/server/node_modules/better-sqlite3');
const db = new Database('/var/lib/shipway/shipway.db', { readonly: true });
for (const key of ['mysql_admin_url', 'postgres_admin_url']) {
  const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(key);
  console.log(key + ' = ' + (row ? JSON.parse(row.value) : '(not set)'));
}
"
```

Each printed URL is `mysql://shipway_admin:<password>@127.0.0.1:3306` / `postgres://shipway_admin:<password>@127.0.0.1:5432/postgres` — copy the password out of it and append matching lines to the secrets file (creating it if needed):

```bash
echo "MYSQL_ADMIN_PASSWORD=<password from mysql_admin_url>" | sudo tee -a /root/.shipway-install-secrets
echo "POSTGRES_ADMIN_PASSWORD=<password from postgres_admin_url>" | sudo tee -a /root/.shipway-install-secrets
sudo chmod 0600 /root/.shipway-install-secrets
sudo ./setup/install.sh
```

That re-run is now a normal, safe no-op for these two accounts (the ALTER USER/ALTER ROLE just reasserts the same password), and every other step behaves exactly as any other re-run.

*Option B — deliberately rotate the password instead.* If you'd rather not (or can't) recover the old one, re-run with `SHIPWAY_ROTATE_DB_ADMIN=1`:

```bash
sudo SHIPWAY_ROTATE_DB_ADMIN=1 ./setup/install.sh
```

This mints a fresh password, pushes it live with `ALTER USER`/`ALTER ROLE` as before, **and** writes `bootstrap.json` with `force_admin_urls: true`, which tells Shipway (on the restart this same run triggers) to overwrite its stored `mysql_admin_url`/`postgres_admin_url` settings to match — narrowly, only those two keys, nothing else you've configured in Settings is touched. Anything holding a connection open with the old password will need to reconnect. Only ever pass this flag deliberately; it's not needed for a normal install or a normal re-run.

**Resetting the admin password.**
There is no supported way to do this from within Shipway today: there's no "forgot password" flow, and the setup wizard's admin-creation step only runs once, before any user exists, so it can't be used to replace a lost password later. If you're still logged in as an owner or admin somewhere, use that session to invite a new admin (Settings > Team) rather than trying to recover the old password.

If you're completely locked out (no active session, no other admin), the only honest option is direct database surgery. Ubuntu 24.04 minimal images and this installer don't ship the `sqlite3` CLI, so do this instead with the `better-sqlite3` and `argon2` packages already vendored under `/opt/shipway/server/node_modules` (the exact ones Shipway itself uses to store and verify passwords — `argon2.hash()` defaults to argon2id, matching `server/src/lib/passwords.ts`, and the `users` table's password column is `password_hash`):

```bash
sudo systemctl stop shipway
sudo cp /var/lib/shipway/shipway.db /var/lib/shipway/shipway.db.bak-$(date +%Y%m%d)   # back it up first

sudo /opt/node/22/bin/node -e "
const argon2 = require('/opt/shipway/server/node_modules/argon2');
const Database = require('/opt/shipway/server/node_modules/better-sqlite3');
(async () => {
  const email = 'admin@example.com';        // <-- the locked-out user's email
  const newPassword = 'choose-a-strong-password'; // <-- the new password
  const hash = await argon2.hash(newPassword);
  const db = new Database('/var/lib/shipway/shipway.db');
  const info = db.prepare('UPDATE users SET password_hash = ? WHERE email = ?').run(hash, email);
  if (info.changes !== 1) {
    throw new Error('expected to update exactly 1 row, updated ' + info.changes + ' — check the email and try again');
  }
  console.log('password updated for', email);
})();
"

sudo systemctl start shipway
```

This is not a supported, documented (beyond this), or tested-in-CI procedure — get the `UPDATE` wrong and you can corrupt the database, which is why the command above refuses to proceed unless exactly one row matched. Treat it as a last resort rather than a normal recovery path; re-run the invite flow (Settings > Team, from another admin session) instead whenever that's an option.

## Non-interactive / unattended install

Every prompt `install.sh` asks can be answered via environment variables instead, for scripted or repeatable installs:

| Variable | Replaces | Required? |
|---|---|---|
| `SHIPWAY_BASE_DOMAIN` | "Base domain" prompt | Yes, if unattended |
| `SHIPWAY_SERVER_IP` | "Server public IP" prompt | Yes, if unattended |
| `SHIPWAY_CF_API_TOKEN` | "Cloudflare API token" prompt | Yes, if unattended |
| `SHIPWAY_ACME_EMAIL` | "ACME/Let's Encrypt contact email" prompt | Yes, if unattended |
| `SHIPWAY_NONINTERACTIVE=1` | The "DNS doesn't resolve yet, continue anyway? [y/N]" confirmation | No, only needed if DNS might not have propagated yet |
| `SHIPWAY_REPO_URL` | Nothing to run from | Only if not running from inside a checkout (see below) |
| `SHIPWAY_ROTATE_DB_ADMIN=1` | Nothing — it's not a normal-install variable | No. Only relevant when recovering from a lost `/root/.shipway-install-secrets` on an already-live server; see "Lost `/root/.shipway-install-secrets` on an already-live server" under Troubleshooting. Never set it for a routine unattended install. |

A fully unattended run, from inside a checkout:

```bash
sudo SHIPWAY_BASE_DOMAIN=intcore.dev \
  SHIPWAY_SERVER_IP=203.0.113.10 \
  SHIPWAY_CF_API_TOKEN=your-token-here \
  SHIPWAY_ACME_EMAIL=ops@intcore.dev \
  SHIPWAY_NONINTERACTIVE=1 \
  ./setup/install.sh
```

If you're not running the script from inside a Shipway checkout (for example, a provisioning tool that only copies `setup/install.sh` itself onto the box), set `SHIPWAY_REPO_URL` to a git URL and the installer clones it instead:

```bash
sudo SHIPWAY_REPO_URL=https://github.com/your-org/shipway.git \
  SHIPWAY_BASE_DOMAIN=intcore.dev \
  SHIPWAY_SERVER_IP=203.0.113.10 \
  SHIPWAY_CF_API_TOKEN=your-token-here \
  SHIPWAY_ACME_EMAIL=ops@intcore.dev \
  SHIPWAY_NONINTERACTIVE=1 \
  ./install.sh
```

Every other preflight check (root, disk space, ports 80/443, outbound connectivity, Cloudflare token/zone validity) still runs and still fails loudly, with no env var to bypass them: they check things that are either objectively true or false about the box and the credentials, not judgment calls for a human to override.
