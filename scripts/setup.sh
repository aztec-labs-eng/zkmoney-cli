#!/bin/sh
# Builds the zk.money packages the CLI compiles against: the wallet repository, zkmoney, at the pinned
# commit, fetched into .public/, with cli/ joined to its pnpm workspace. Needs the tools the wallet's
# contract build uses: pnpm 9, Node.js 24.15 or later, the Aztec 6.0.0 toolchain, Foundry and Yarn through corepack.
#
# ZKMONEY_WALLET_DIR=<checkout> builds against a local wallet checkout instead, for wallet changes
# that are not pinned here. That checkout compiles its own contracts (`pnpm build-contracts`), and its
# pnpm-workspace.yaml and pnpm-lock.yaml gain cli/, which must not be committed there.
set -eu

WALLET_REPO=https://github.com/aztec-labs-eng/zkmoney.git
# The wallet release v0.1.32.
WALLET_COMMIT=1157d19ed18dbbb75488e479c1873e10913c7ec6

root=$(cd "$(dirname "$0")/.." && pwd)

# The wallet's L1 contracts compile only with the forge the Aztec toolchain ships, so it goes ahead of any other Foundry.
aztec_bin="$HOME/.aztec/current/internal-bin"
[ ! -x "$aztec_bin/forge" ] || PATH="$aztec_bin:$PATH"

if [ -n "${ZKMONEY_WALLET_DIR:-}" ]; then
  dir=$(cd "$ZKMONEY_WALLET_DIR" && pwd)
else
  dir="$root/.public/zkmoney"
  [ -d "$dir/.git" ] || git init -q "$dir"
  # The pinned commit alone: the wallet's history runs to gigabytes.
  git -C "$dir" fetch -q --depth 1 "$WALLET_REPO" "$WALLET_COMMIT"
  git -C "$dir" checkout -q --force FETCH_HEAD
  # The submodules are public, so their SSH URLs are read over HTTPS and need no key.
  git -C "$dir" -c url.https://github.com/.insteadOf=git@github.com: \
    submodule update -q --init --recursive --depth 1
fi
cli=$(node -e 'console.log(require("node:path").relative(process.argv[1], process.argv[2]))' "$dir" "$root/cli")
grep -qx "  - $cli" "$dir/pnpm-workspace.yaml" || printf '  - %s\n' "$cli" >> "$dir/pnpm-workspace.yaml"

cd "$dir"
pnpm install --no-frozen-lockfile
[ -n "${ZKMONEY_WALLET_DIR:-}" ] || pnpm build-contracts
pnpm --filter '@obsidion/zkmoney-cli^...' --filter '!@oxide/*' -r --if-present run build
