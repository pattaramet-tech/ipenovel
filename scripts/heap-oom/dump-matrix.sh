#!/usr/bin/env bash
# IPE-APP-HEAP-01 evidence: BEFORE/AFTER response dumps + memory profiles for
# the procedures this fix touches, through the real router (profile-run.mjs).
#
# Usage: bash dump-matrix.sh <before|after> <phase>
#   phase=dumps   : the differential matrix (11 novels x 3 sessions + library,
#                   cart, admin list) at a 1024 MB heap, responses saved
#   phase=big     : the five largest novels + the whole-table admin call,
#                   profiled at their own heap limits
# Every run is a fresh process against the same synthetic database.
set -u
PHASE_TAG="$1"
PHASE="$2"
if [ -z "${PHASE_TAG:-}" ] || [ -z "${PHASE:-}" ]; then
  echo "usage: dump-matrix.sh <before|after> <dumps|big>" >&2
  exit 2
fi
REPO="C:/ai-workspace/ipenovel-heap-oom"
EV="C:/ai-workspace/ipe-heap-01-evidence/profiles/${PHASE_TAG}"
MEM_DUMPS=1536
HEAP_DUMPS=1024
export DATABASE_URL="mysql://root:heapoom_local_only@ipe-heap-oom-mariadb:3306/ipenovel_test"
cd "$REPO" || exit 2

run() {
  local label="$1" heap="$2" mem="$3" proc="$4" session="$5" input="$6" out="$7"
  if [ -f "$EV/${label}.summary.json" ]; then echo "skip $label (exists)"; return 0; fi
  node scripts/heap-oom/profile-run.mjs --engine docker --source "$REPO" \
    --memory-mb "$mem" --heap-mb "$heap" --label "$label" \
    --procedure "$proc" --session "$session" --input "$input" \
    --evidence-dir "$EV" ${out:+--out "$out"} 2>&1 | tail -1
}

if [ "$PHASE" = "dumps" ]; then
  i=0
  for novel in 831 1 100 300 500 581 715 541 365 765 830; do
    for session in anonymous user:50 admin:1; do
      i=$((i + 1))
      run "${PHASE_TAG}-episodes-$(echo "$session" | tr ':' '-')-n${novel}" "$HEAP_DUMPS" "$MEM_DUMPS" \
        novels.episodes "$session" "{\"novelId\":${novel}}" "resp/episodes/$(echo "$session" | tr ':' '-')/n${novel}.json"
    done
  done
  run "${PHASE_TAG}-myLibrary-user50" "$HEAP_DUMPS" "$MEM_DUMPS" reader.myLibrary user:50 '{}' resp/reader/myLibrary/user50-all.json
  run "${PHASE_TAG}-myLibrary-user50-n831" "$HEAP_DUMPS" "$MEM_DUMPS" reader.myLibrary user:50 '{"novelId":831}' resp/reader/myLibrary/user50-n831.json
  run "${PHASE_TAG}-myLibrary-user51" "$HEAP_DUMPS" "$MEM_DUMPS" reader.myLibrary user:51 '{}' resp/reader/myLibrary/user51-all.json
  run "${PHASE_TAG}-orders.list-user43" "$HEAP_DUMPS" "$MEM_DUMPS" orders.list user:43 '{"expectedUserId":43}' resp/orders/list/user43.json
  run "${PHASE_TAG}-cart.get-user50" "$HEAP_DUMPS" "$MEM_DUMPS" cart.get user:50 '{}' resp/cart/get/user50.json
elif [ "$PHASE" = "extra" ]; then
  # Surfaces that embed order items through getOrderItems(): the admin payment
  # review lists (capped at 50 payments, uncapped content per item) and the
  # admin order detail. Needs payment-review-fixture.mjs run once.
  run "${PHASE_TAG}-orders.list-user43" "$HEAP_DUMPS" "$MEM_DUMPS" orders.list user:43 '{"expectedUserId":43}' resp/orders/list/user43.json
  run "${PHASE_TAG}-admin.payments.pending-admin1" "$HEAP_DUMPS" "$MEM_DUMPS" admin.payments.pending admin:1 '{}' resp/admin/payments/pending-admin1.json
  run "${PHASE_TAG}-admin.payments.approved-admin1" "$HEAP_DUMPS" "$MEM_DUMPS" admin.payments.approved admin:1 '{}' resp/admin/payments/approved-admin1.json
  run "${PHASE_TAG}-admin.orders.detail-admin1-o2364" "$HEAP_DUMPS" "$MEM_DUMPS" admin.orders.detail admin:1 '{"orderId":2364}' resp/admin/orders/detail-admin1-o2364.json
elif [ "$PHASE" = "big" ]; then
  for novel in 581 715 541 365 765; do
    run "${PHASE_TAG}-episodes-anonymous-n${novel}-heap2048" 2048 3072 novels.episodes anonymous "{\"novelId\":${novel}}" ""
    run "${PHASE_TAG}-episodes-user50-n${novel}-heap2048" 2048 3072 novels.episodes user:50 "{\"novelId\":${novel}}" ""
    run "${PHASE_TAG}-episodes-admin1-n${novel}-heap2048" 2048 3072 novels.episodes admin:1 "{\"novelId\":${novel}}" ""
  done
  run "${PHASE_TAG}-admin.getAllEpisodes-admin1-heap1024" 1024 1536 admin.getAllEpisodes admin:1 '{}' ""
  run "${PHASE_TAG}-admin.getAllEpisodes-author3-heap1024" 1024 1536 admin.getAllEpisodes author:3 '{}' ""
  run "${PHASE_TAG}-admin.getAllEpisodes-admin1-n581-heap1024" 1024 1536 admin.getAllEpisodes admin:1 '{"novelId":581}' ""
elif [ "$PHASE" = "scoped" ]; then
  # AFTER-only: the scoped form of admin.getAllEpisodes. The base commit
  # ignores the input and reads the whole table (see the two -n581 runs in
  # "big" above, both heap-limit aborts).
  run "${PHASE_TAG}-admin.getAllEpisodes-admin1-n581-scoped" 1024 1536 admin.getAllEpisodes admin:1 '{"novelId":581}' resp/admin/getAllEpisodes/admin1-n581.json
  run "${PHASE_TAG}-admin.getAllEpisodes-admin1-n831-scoped" 1024 1536 admin.getAllEpisodes admin:1 '{"novelId":831}' resp/admin/getAllEpisodes/admin1-n831.json
  run "${PHASE_TAG}-admin.getAllEpisodes-admin1-all-scoped" 1024 1536 admin.getAllEpisodes admin:1 '{}' ""
  run "${PHASE_TAG}-admin.getAllEpisodes-author3-all-scoped" 1024 1536 admin.getAllEpisodes author:3 '{}' resp/admin/getAllEpisodes/author3-all.json
  run "${PHASE_TAG}-admin.getAllEpisodes-author3-own-n11" 1024 1536 admin.getAllEpisodes author:3 '{"novelId":11}' resp/admin/getAllEpisodes/author3-n11.json
  run "${PHASE_TAG}-admin.getAllEpisodes-author3-foreign-n581" 1024 1536 admin.getAllEpisodes author:3 '{"novelId":581}' resp/admin/getAllEpisodes/author3-n581.json
fi
echo "matrix ${PHASE_TAG}/${PHASE} done"
