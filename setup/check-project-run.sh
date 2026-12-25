#!/usr/bin/env bash
#
# setup/check-project-run.sh <project-slug>: checks, on a real server, that a command of the terminal or
# of a preview's build really is closed off. Changes nothing. Run it as deployer, after installing the
# root helper, with the slug of a project that has been deployed here:
#
#   sudo -u deployer bash /opt/shipway/setup/check-project-run.sh my-project
#
# Every line must say ok. If one does not, leave the terminal and previews off.
set -euo pipefail

slug="${1:?usage: check-project-run.sh <project-slug>}"
app="/var/deploy/apps/$slug"

# Expanded inside the sandbox, not here.
# shellcheck disable=SC2016
probe='
check() { if eval "$2" > /dev/null 2>&1; then echo "ok    $1"; else echo "FAIL  $1"; bad=1; fi; }
bad=0
check "runs as deployer, not root" "[ \"$(id -un)\" = deployer ]"
check "has no way to root" "! sudo -n true"
check "starts in the live release" "[ -n \"$(ls -A .)\" ]"
check "can write in the live release" "touch .shipway-check && rm .shipway-check"
check "sees no other project" "[ \"$(ls -A /var/deploy/apps | wc -l)\" -eq 1 ]"
check "sees nothing else of deployer" "[ \"$(ls -A /var/deploy)\" = apps ]"
check "cannot read the secrets of Shipway" "! ls /var/lib/shipway"
check "cannot read the code of Shipway" "! ls /opt/shipway"
check "cannot write outside the project" "! touch /etc/shipway-check && ! touch /usr/local/shipway-check"
check "cannot see other processes" "! ps -e -o args= | grep -q [n]ginx"
check "cannot reach systemd" "! systemctl --no-pager list-units"
exit "$bad"'

echo "shared folder writable (the terminal):"
printf '%s' "$probe" | sudo shipway-sysops project-run "$slug" none check1 current rw
echo "shared folder read-only (a preview's build):"
printf '%s' "$probe" | sudo shipway-sysops project-run "$slug" none check2 current ro
if printf 'touch %q/shared/.shipway-check' "$app" | sudo shipway-sysops project-run "$slug" none check3 current ro > /dev/null 2>&1; then
  echo "FAIL  cannot write in a read-only shared folder"
  exit 1
fi
echo "ok    cannot write in a read-only shared folder"
