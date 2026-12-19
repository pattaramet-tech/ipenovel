#!/usr/bin/env bash
# IPE-APP-HEAP-01 evidence: supplementary BASE-COMMIT profiles. They need the
# base sources, which the fix worktree no longer has, so they run against a
# detached worktree at 8ae8a49:
#
#   git worktree add --detach <base> 8ae8a49
#   cp scripts/heap-oom/profile-run.mjs scripts/heap-oom/profile-procedure.ts <base>/scripts/heap-oom/
#   bash scripts/heap-oom/baseline-extras.sh <base>
#
#   1. admin.getAllEpisodes with a DOUBLED heap (2048 MB in a 3072 MB
#      container): raising the limit only delays the abort.
#   2. the post-GC floor of the heavy storefront calls, taken with the
#      corrected probe (profile-procedure.ts drops its own serialization
#      temporaries and samples from a fresh stack).
set -u
BASE="${1:?usage: baseline-extras.sh <path to the base-commit worktree>}"
EV="C:/ai-workspace/ipe-heap-01-evidence/profiles/before"
export DATABASE_URL="mysql://root:heapoom_local_only@ipe-heap-oom-mariadb:3306/ipenovel_test"
cd "C:/ai-workspace/ipenovel-heap-oom" || exit 2

run() {
  local label="$1" heap="$2" mem="$3" proc="$4" session="$5" input="$6"
  if [ -f "$EV/${label}.summary.json" ]; then echo "skip $label (exists)"; return 0; fi
  node scripts/heap-oom/profile-run.mjs --engine docker --source "$BASE" \
    --memory-mb "$mem" --heap-mb "$heap" --label "$label" \
    --procedure "$proc" --session "$session" --input "$input" \
    --evidence-dir "$EV" 2>&1 | tail -1
}

run "before-admin.getAllEpisodes-admin1-heap2048" 2048 3072 admin.getAllEpisodes admin:1 '{}'
for session in anonymous user:50 admin:1; do
  tag="$(echo "$session" | tr ':' '-')"
  run "before-pg2-episodes-${tag}-n581" 1024 1536 novels.episodes "$session" '{"novelId":581}'
done
run "before-pg2-admin.payments.pending-admin1" 1024 1536 admin.payments.pending admin:1 '{}'
echo "baseline extras done"
