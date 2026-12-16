#!/usr/bin/env bash
# Fetch origin/main over SSH with a read-only GitHub deploy key, so Replit never
# asks to pass GitHub credentials.  The key is the Replit secret
# DEPLOY_SSH_PRIVATE_KEY (name only; the value is never printed or stored).
# Fetches `main` only, parks anything the workspace committed or edited on a
# dated backup branch / stash, then hard-resets to origin/main.
set -euo pipefail
REPO_SSH="git@github.com:tomoeric/mojo-expense.git"
if [ -z "${DEPLOY_SSH_PRIVATE_KEY:-}" ]; then
  echo "DEPLOY FETCH FAILED: the Replit secret DEPLOY_SSH_PRIVATE_KEY is not set in this app.  Add the read-only deploy key to tomoeric/mojo-expense in GitHub and the private key as that secret, or use the old git fetch block." >&2
  exit 1
fi
KEY="$(mktemp)"
trap 'rm -f "$KEY"' EXIT
chmod 600 "$KEY"
# A pasted key can lose its line breaks; rebuild them when the body is one line.
python3 - "$KEY" <<'PY'
import os, re, sys
k = os.environ["DEPLOY_SSH_PRIVATE_KEY"].replace("\\n", "\n").strip()
m = re.match(r"(-----BEGIN [A-Z ]+-----)\s*(.*?)\s*(-----END [A-Z ]+-----)$", k, re.S)
if m:
    body = re.sub(r"\s+", "", m.group(2))
    k = m.group(1) + "\n" + "\n".join(body[i:i+70] for i in range(0, len(body), 70)) + "\n" + m.group(3)
elif "-----" not in k:
    # Only the base64 body was pasted (no BEGIN/END lines): wrap it.
    body = re.sub(r"\s+", "", k)
    k = "-----BEGIN OPENSSH PRIVATE KEY-----\n" + "\n".join(body[i:i+70] for i in range(0, len(body), 70)) + "\n-----END OPENSSH PRIVATE KEY-----"
open(sys.argv[1], "w").write(k + "\n")
PY
export GIT_SSH_COMMAND="ssh -i $KEY -o IdentitiesOnly=yes -o BatchMode=yes -o ConnectTimeout=15 -o StrictHostKeyChecking=accept-new"
if ! git fetch "$REPO_SSH" "+refs/heads/main:refs/remotes/origin/main"; then
  echo "DEPLOY FETCH FAILED: GitHub rejected the deploy key or could not be reached." >&2
  exit 1
fi
if ! git merge-base --is-ancestor HEAD origin/main; then
  B="backup-local-$(date +%s)"
  git branch "$B"
  echo "Workspace commits parked on branch $B"
fi
if [ -n "$(git status --porcelain --untracked-files=no)" ]; then
  git stash push -q -m "deploy-fetch $(date +%s)" && echo "Uncommitted workspace edits parked in git stash"
fi
git reset --hard origin/main
git rev-parse --short HEAD
