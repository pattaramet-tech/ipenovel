#!/usr/bin/env bash
# IPE-APP-HEAP-01-R1 evidence: RUNTIME PARITY - the candidate under production's
# runtime, on the surfaces the review named.
#
# Production runs Node.js 22.11.0 with a V8 heap limit of 4,144 MiB. Both are
# reproduced here explicitly: the Node image, and --max-old-space-size=4096,
# which is what gives 4,144 MiB on Node 22.11.0. (The default limit depends on
# the memory the runtime sees - 2,096 MiB on this host's Docker VM - so it is
# never left to the default.) Every summary records process.version and the
# V8 heap_size_limit of the process that was measured.
#
# Usage: bash node-parity.sh <tag> <phase> [source-dir]
#   tag          label prefix and profile folder under the evidence directory
#   phase        surfaces    admin import, payment review and the largest novel's
#                            TOC, each once; responses saved where a reference
#                            dump exists (resp/, same names as dump-matrix.sh)
#                dumps       the whole response matrix of dump-matrix.sh
#                            (dumps + extra + scoped) for compare-responses.mjs
#                concurrent  all of them read at once (8 at a time, 3 rounds)
#   source-dir   the tree to measure: this worktree by default, or an export of
#                the base commit for a negative control (it is expected to abort
#                on admin.getAllEpisodes, at any heap limit).
#
# Synthetic database only (profile-run.mjs refuses anything else).
set -u
TAG="${1:-}"
PHASE="${2:-}"
REPO="${3:-C:/ai-workspace/ipenovel-heap-oom}"
if [ -z "${TAG:-}" ] || [ -z "${PHASE:-}" ]; then
  echo "usage: node-parity.sh <tag> <surfaces|dumps|concurrent> [source-dir]" >&2
  exit 2
fi
EV="C:/ai-workspace/ipe-heap-01-evidence/profiles/${TAG}"
# Production's runtime, pinned.
IMAGE="${PARITY_IMAGE:-node:22.11.0-bookworm-slim}"
HEAP="${PARITY_HEAP_MB:-4096}"     # --max-old-space-size in MiB -> V8 heap_size_limit 4,144 MiB on Node 22.11.0
MEM="${PARITY_MEMORY_MB:-5632}"    # container limit: the heap limit plus non-heap headroom
export DATABASE_URL="mysql://root:heapoom_local_only@ipe-heap-oom-mariadb:3306/ipenovel_test"
cd "$REPO" || exit 2
mkdir -p "$EV"

run() {
  local label="$1" proc="$2" session="$3" input="$4" out="$5"
  if [ -f "$EV/${label}.summary.json" ]; then echo "skip $label (exists)"; return 0; fi
  node scripts/heap-oom/profile-run.mjs --engine docker --source "$REPO" \
    --image "$IMAGE" --memory-mb "$MEM" --heap-mb "$HEAP" --label "$label" \
    --procedure "$proc" --session "$session" --input "$input" \
    --evidence-dir "$EV" ${out:+--out "$out"} 2>&1 | tail -1
}

case "$PHASE" in
  surfaces)
    # Admin import: what /admin/import-episodes asks for (the selected novel),
    # and what a client cached from before this fix still sends (no novel).
    run "${TAG}-admin.getAllEpisodes-admin1-n581-scoped" admin.getAllEpisodes admin:1 '{"novelId":581}' resp/admin/getAllEpisodes/admin1-n581.json
    run "${TAG}-admin.getAllEpisodes-admin1-all-scoped" admin.getAllEpisodes admin:1 '{}' ""
    run "${TAG}-admin.getAllEpisodes-author3-all-scoped" admin.getAllEpisodes author:3 '{}' resp/admin/getAllEpisodes/author3-all.json
    # Payment review: both lists the dashboard loads on mount, and an order detail.
    run "${TAG}-admin.payments.pending-admin1" admin.payments.pending admin:1 '{}' resp/admin/payments/pending-admin1.json
    run "${TAG}-admin.payments.approved-admin1" admin.payments.approved admin:1 '{}' resp/admin/payments/approved-admin1.json
    run "${TAG}-admin.orders.detail-admin1-o2364" admin.orders.detail admin:1 '{"orderId":2364}' resp/admin/orders/detail-admin1-o2364.json
    # The largest novel (4,131 episodes, 438 MB of text): anonymous, signed-in reader, admin.
    for session in anonymous user:50 admin:1; do
      run "${TAG}-episodes-${session//:/-}-n581" novels.episodes "$session" '{"novelId":581}' "resp/episodes/${session//:/-}/n581.json"
    done
    ;;
  dumps)
    for novel in 831 1 100 300 500 581 715 541 365 765 830; do
      for session in anonymous user:50 admin:1; do
        run "${TAG}-episodes-${session//:/-}-n${novel}" novels.episodes "$session" "{\"novelId\":${novel}}" "resp/episodes/${session//:/-}/n${novel}.json"
      done
    done
    run "${TAG}-myLibrary-user50" reader.myLibrary user:50 '{}' resp/reader/myLibrary/user50-all.json
    run "${TAG}-myLibrary-user50-n831" reader.myLibrary user:50 '{"novelId":831}' resp/reader/myLibrary/user50-n831.json
    run "${TAG}-myLibrary-user51" reader.myLibrary user:51 '{}' resp/reader/myLibrary/user51-all.json
    run "${TAG}-orders.list-user43" orders.list user:43 '{"expectedUserId":43}' resp/orders/list/user43.json
    run "${TAG}-cart.get-user50" cart.get user:50 '{}' resp/cart/get/user50.json
    run "${TAG}-admin.payments.pending-admin1" admin.payments.pending admin:1 '{}' resp/admin/payments/pending-admin1.json
    run "${TAG}-admin.payments.approved-admin1" admin.payments.approved admin:1 '{}' resp/admin/payments/approved-admin1.json
    run "${TAG}-admin.orders.detail-admin1-o2364" admin.orders.detail admin:1 '{"orderId":2364}' resp/admin/orders/detail-admin1-o2364.json
    run "${TAG}-admin.getAllEpisodes-admin1-n581-scoped" admin.getAllEpisodes admin:1 '{"novelId":581}' resp/admin/getAllEpisodes/admin1-n581.json
    run "${TAG}-admin.getAllEpisodes-admin1-n831-scoped" admin.getAllEpisodes admin:1 '{"novelId":831}' resp/admin/getAllEpisodes/admin1-n831.json
    run "${TAG}-admin.getAllEpisodes-author3-all-scoped" admin.getAllEpisodes author:3 '{}' resp/admin/getAllEpisodes/author3-all.json
    run "${TAG}-admin.getAllEpisodes-author3-own-n11" admin.getAllEpisodes author:3 '{"novelId":11}' resp/admin/getAllEpisodes/author3-n11.json
    run "${TAG}-admin.getAllEpisodes-author3-foreign-n581" admin.getAllEpisodes author:3 '{"novelId":581}' resp/admin/getAllEpisodes/author3-n581.json
    ;;
  concurrent)
    # Everything at once: 8 workers over 8 different reads, 3 rounds each
    # (24 calls). Every response is hashed, so the report shows each read
    # returning the same bytes under concurrency as it does alone.
    MIX='[{"procedure":"novels.episodes","session":"anonymous","input":{"novelId":581}},{"procedure":"novels.episodes","session":"user:50","input":{"novelId":581}},{"procedure":"novels.episodes","session":"anonymous","input":{"novelId":715}},{"procedure":"admin.payments.pending","session":"admin:1","input":{}},{"procedure":"admin.payments.approved","session":"admin:1","input":{}},{"procedure":"admin.getAllEpisodes","session":"admin:1","input":{"novelId":581}},{"procedure":"admin.getAllEpisodes","session":"admin:1","input":{}},{"procedure":"reader.myLibrary","session":"user:50","input":{}}]'
    node scripts/heap-oom/profile-run.mjs --engine docker --source "$REPO" \
      --image "$IMAGE" --memory-mb "$MEM" --heap-mb "$HEAP" --label "${TAG}-concurrent-read" \
      --procedure mix --mix "$MIX" --workers 8 --rounds 3 \
      --evidence-dir "$EV" 2>&1 | tail -1
    ;;
  *)
    echo "usage: node-parity.sh <tag> <surfaces|dumps|concurrent> [source-dir]" >&2
    exit 2
    ;;
esac
echo "parity ${TAG}/${PHASE} done ($IMAGE, --max-old-space-size=$HEAP, container $MEM MB)"
