#!/usr/bin/env bash
# ci/memory-sampler against fake top, sysctl, memory_pressure, vm_stat and footprint; reads nothing from this machine.
# Assertions use [ ], not [[ ]]: macOS bash 3.2 does not exit on a failed [[ ]] under set -e.
set -euo pipefail
source "$(dirname "$0")/test_assertions.sh"

script="$(cd "$(dirname "$0")" && pwd)/memory-sampler"
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
mkdir "$work/bin"
# Keep elapsed-time assertions independent of probes crossing a wall-clock second.
export MEMORY_SAMPLER_TEST_SOURCE="$script"
cat > "$work/bin/sampler" <<'EOF'
#!/usr/bin/env bash
unset SECONDS # Disable Bash's automatic updates.
SECONDS=0
# With MEMORY_SAMPLER_TEST_STEPS set, each poll's sleep moves the fakes to the next sample's fixture.
sleep() {
  SECONDS=$((SECONDS + $1))
  [[ -z "${MEMORY_SAMPLER_TEST_STEPS:-}" ]] || echo $(( $(cat "$MEMORY_SAMPLER_TEST_STEPS") + 1 )) > "$MEMORY_SAMPLER_TEST_STEPS"
}
source "$MEMORY_SAMPLER_TEST_SOURCE" "$@"
EOF
script="$work/bin/sampler"
chmod +x "$script"
# Each fake prints the fixture for the current sample, "$work/n".
for tool in top sysctl memory_pressure vm_stat footprint; do
  # shellcheck disable=SC2016 # The fake expands $(cat n) when it runs.
  printf '#!/usr/bin/env bash\ncat "%s/%s.$(cat "%s/n")"\n' "$work" "$tool" "$work" > "$work/bin/$tool"
  chmod +x "$work/bin/$tool"
done
# A sample that begins a burst also runs these.
# shellcheck disable=SC2016 # The fakes expand their arguments when they run.
printf '#!/usr/bin/env bash\necho "$*"\n' | tee "$work/bin/ps" > "$work/bin/xcrun"
# shellcheck disable=SC2016
printf '#!/usr/bin/env bash\necho "stack of $1" > "${@: -1}"\n' > "$work/bin/sample"
chmod +x "$work/bin/ps" "$work/bin/sample" "$work/bin/xcrun"
use_fake_tools "$work/bin"
log="$work/memory.log" xcodebuild_log="$work/xcodebuild.log"

# fixture N SWAP_USED_MB SIMRENDERSERVER_MEM SIMRENDERSERVER_PEAK_BYTES
fixture() {
  printf 'total = 3072.00M  used = %s  free = 0.00M  (encrypted)\n' "$2" > "$work/sysctl.$1"
  printf 'Processes: 400 total\nPID    COMMAND          MEM\n3800   SimRenderServer  %s\n5560   xcodebuild       245M\n18223  Talaria          76M\n' "$3" > "$work/top.$1"
  echo "System-wide memory free percentage: 12%" > "$work/memory_pressure.$1"
  printf 'Pages stored in compressor:    100.\nSwapins:     7.\nSwapouts:    9.\nPages free:  1.\n' > "$work/vm_stat.$1"
  printf 'Auxiliary data:\n    phys_footprint: 1 B\n    phys_footprint_peak: %s B\n' "$4" > "$work/footprint.$1"
}
started() { echo "Test Case '-[TalariaTests.$1]' started." >> "$xcodebuild_log"; }
sample() { echo "$1" > "$work/n"; "$script" sample "$log" "$xcodebuild_log"; }

# Before any test starts; then swap peaks during one test and SimRenderServer (in G) during another.
fixture 1 0.00M 300M 734003200
sample 1
started "ChatHostedTests testOpens"
fixture 2 2048.50M 1.5G 2147483648
sample 2
echo "Test Case '-[TalariaTests.ChatHostedTests testOpens]' passed (1.000 seconds)." >> "$xcodebuild_log"
started "StreamHostedTests testSteers"
fixture 3 2900.00M 2860M+ 3221225472
sample 3
fixture 4 1024.00M 512K 3221225472
sample 4

[ "$(grep -c '^=== ' "$log")" = 4 ]
grep -q '^=== .* test: none$' "$log"
grep -q '^SimRenderServer: 2860M+ (peak 3072 MB)$' "$log"
grep -q '^Pages stored in compressor: 100.;Swapins: 7.;Swapouts: 9.$' "$log"
grep -q '^System-wide memory free percentage: 12%$' "$log"
grep -q '^5560   xcodebuild       245M$' "$log"
[ "$(grep '^#sample' "$log" | cut -f 3-)" = $'0\t300\tnone\t700\n2048\t1536\tChatHostedTests testOpens\t2048\n2900\t2860\tStreamHostedTests testSteers\t3072\n1024\t0\tStreamHostedTests testSteers\t3072' ]
# The lifetime peak catches a spike between samples, or while a starved runner stalls the sampler: the first sample
# whose peak reached the maximum names the test that was running.
[ "$("$script" summary "$log")" = "- Memory peaks over 4 samples: swap used 2900 MB (StreamHostedTests testSteers); SimRenderServer 2860 MB (StreamHostedTests testSteers); SimRenderServer lifetime peak 3072 MB (first seen in StreamHostedTests testSteers)" ]

# An unreadable peak records 0 rather than losing the sample.
printf 'phys_footprint_peak: unavailable\n' > "$work/footprint.4"
sample 4
[ "$(grep '^#sample' "$log" | tail -n 1 | cut -f 3-)" = $'1024\t0\tStreamHostedTests testSteers\t0' ]
[ "$(grep -c '^#sample' "$log")" = 5 ]

# A missing SimRenderServer or xcodebuild log still samples; an empty log says so.
printf 'PID    COMMAND          MEM\n1  launchd  12M\n' > "$work/top.4"
rm "$xcodebuild_log"
sample 4
grep -q '^SimRenderServer: not running$' "$log"
[ "$(grep '^#sample' "$log" | tail -n 1 | cut -f 3-)" = $'1024\t0\tnone\t0' ]
[ "$("$script" summary /dev/null)" = "- Memory: no samples" ]

# A burst leaves its evidence beside the log once, however long it lasts, and a later one leaves its own (TAL-3657): the
# processes, a SimRenderServer stack, and a window from two minutes before the sample that preceded it. A burst that came
# and went between two samples shows only in the lifetime peak. Main run 53134022939 went 222 to 1741 MB like that.
burst_log="$work/burst.log" evidence="$work/burst-burst"
fixture 30 0.00M 127M 232783872
fixture 31 0.00M 152M 1825570816
fixture 32 0.00M 511M 1825570816
burst_sample() { echo "$1" > "$work/n"; "$script" sample "$burst_log" "$xcodebuild_log"; }
windows() { find "$evidence" -name '*.window' 2>/dev/null | wc -l | tr -d ' '; }
burst_sample 30
expect_eq "$(windows)" 0
burst_sample 31
burst_sample 32 # Still the same burst.
expect_eq "$(windows)" 1
expect_eq "$(cat "$evidence/1-SimRenderServer.txt")" "stack of 3800"
# Never the processes' arguments: the artifact is public, and one of them was a job token.
expect_eq "$(cat "$evidence/1-processes.txt")" "-Ao pid,ppid,pcpu,rss,etime,comm -r"
before=$(awk -F '\t' '$1 == "#sample" { print $2; exit }' "$burst_log")
read -r start end < "$evidence/1.window"
expect_eq "$start" "$((before - 120))"
"$script" burst-logs "$burst_log"
expect_eq "$(gunzip -c "$evidence/1-system.log.gz")" "simctl spawn booted log show --start @$start --end @$end --style compact"
# A restarted server's lifetime peak starts over, so its burst shows below the previous server's peak.
fixture 33 0.00M 150M 734003200
burst_sample 30
burst_sample 33
expect_eq "$(windows)" 2
# Further bursts are captured up to the limit, and a capture that fails still records the sample.
printf '#!/usr/bin/env bash\nexit 1\n' | tee "$work/bin/sample" "$work/bin/ps" > /dev/null
for _ in 1 2 3; do burst_sample 30; burst_sample 32; done
expect_eq "$(windows)" 3
expect_eq "$(grep -c '^#sample' "$burst_log")" 11

# settle returns once the burst came and went, drains an active burst past its cap, exits early when quiescent past
# the quiescent floor, and skips idle runners in selective mode (TAL-696, TAL-3148, TAL-3260, TAL-3517).
fixture 5 0.00M 300M 3221225472
echo 5 > "$work/n"
[ "$(MEMORY_SETTLE_POLL_SECONDS=10 "$script" settle 600 240)" = "SimRenderServer settled after 20 s: 300 MB, lifetime peak 3072 MB" ]
fixture 5 0.00M 2860M+ 3221225472
[ "$(MEMORY_SETTLE_POLL_SECONDS=0 MEMORY_SETTLE_DRAIN_SECONDS=0 "$script" settle 0 0)" = "SimRenderServer had not settled after 0 s: 2860 MB, lifetime peak 3072 MB" ]
[ "$(MEMORY_SETTLE_POLL_SECONDS=10 "$script" settle 20 20)" = "SimRenderServer had not settled after 200 s: 2860 MB, lifetime peak 3072 MB" ]
# An active burst at launch drains up to MEMORY_SETTLE_DRAIN_SECONDS even when cap is 0 (build exceeded cap).
fixture 19 0.00M 2744M 2940207104
fixture 20 0.00M 111M 2940207104
fixture 21 0.00M 111M 2940207104
fixture 22 0.00M 111M 2940207104
echo 19 > "$work/n"
[ "$(MEMORY_SETTLE_POLL_SECONDS=10 MEMORY_SAMPLER_TEST_STEPS="$work/n" "$script" settle 0 0)" = "SimRenderServer settled after 30 s: 111 MB, lifetime peak 2804 MB" ]
# An active burst when cap expires drains within the bounded drain grace instead of launching tests mid-burst (TAL-3148).
fixture 9 0.00M 111M 134217728
fixture 10 0.00M 425M 2940207104
fixture 11 0.00M 2744M 2940207104
fixture 12 0.00M 111M 2940207104
fixture 13 0.00M 111M 2940207104
fixture 14 0.00M 111M 2940207104
echo 9 > "$work/n"
[ "$(MEMORY_SETTLE_POLL_SECONDS=10 MEMORY_SAMPLER_TEST_STEPS="$work/n" "$script" settle 10 10)" = "SimRenderServer settled after 50 s: 111 MB, lifetime peak 2804 MB" ]
# Quiescent early exit: a calm runner (< 300 MB footprint, < 512 MB swap, no > 1024 MB burst) proceeds once the
# quiescent floor elapses instead of waiting out the full 450 s cap (TAL-3517).
fixture 23 128.00M 180M 262144000
echo 23 > "$work/n"
[ "$(MEMORY_SETTLE_POLL_SECONDS=10 "$script" settle 300 90)" = "SimRenderServer quiescent after 90 s: 180 MB, lifetime peak 250 MB, swap 128 MB" ]
[ "$(MEMORY_SETTLE_POLL_SECONDS=10 "$script" settle 150 0)" = "SimRenderServer quiescent after 0 s: 180 MB, lifetime peak 250 MB, swap 128 MB" ]
# Elevated footprint (>= 300 MB) or elevated swap (>= 512 MB) does not take the quiescent early exit.
fixture 5 0.00M 300M 734003200
echo 5 > "$work/n"
[ "$(MEMORY_SETTLE_POLL_SECONDS=0 "$script" settle 0 0)" = "SimRenderServer had not settled after 0 s: 300 MB, lifetime peak 700 MB" ]
[ "$(MEMORY_SETTLE_POLL_SECONDS=10 "$script" settle 60 20)" = "SimRenderServer had not settled after 60 s: 300 MB, lifetime peak 700 MB" ]
fixture 24 600.00M 180M 262144000
echo 24 > "$work/n"
[ "$(MEMORY_SETTLE_POLL_SECONDS=10 "$script" settle 60 20)" = "SimRenderServer had not settled after 60 s: 180 MB, lifetime peak 250 MB" ]
printf 'PID    COMMAND          MEM\n1  launchd  12M\n' > "$work/top.5"
echo 5 > "$work/n"
[ "$(MEMORY_SETTLE_POLL_SECONDS=0 "$script" settle 0 0)" = "SimRenderServer quiescent after 0 s: 0 MB, lifetime peak 0 MB, swap 0 MB" ]
# Selective mode skips the fixed post-boot wait unless SimRenderServer is currently active (>= 400 MB), in which case
# it drains until 3 consecutive samples < 400 MB with stable peak, capped at CAP_SECONDS (TAL-3517).
fixture 25 0.00M 250M 2621440000
echo 25 > "$work/n"
[ "$(MEMORY_SETTLE_POLL_SECONDS=10 "$script" settle 180 selective)" = "SimRenderServer idle after 0 s: 250 MB, lifetime peak 2500 MB, swap 0 MB" ]
fixture 26 0.00M 550M 629145600
fixture 27 0.00M 220M 629145600
fixture 28 0.00M 220M 629145600
fixture 29 0.00M 220M 629145600
echo 26 > "$work/n"
[ "$(MEMORY_SETTLE_POLL_SECONDS=10 MEMORY_SAMPLER_TEST_STEPS="$work/n" "$script" settle 180 selective)" = "SimRenderServer settled after 30 s: 220 MB, lifetime peak 600 MB" ]
echo 26 > "$work/n"
[ "$(MEMORY_SETTLE_POLL_SECONDS=10 "$script" settle 30 selective)" = "SimRenderServer had not settled after 30 s: 550 MB, lifetime peak 600 MB" ]
# A dip between two peaks of one burst does not end the wait: settle needs three quiet samples in a row, each under
# 400 MB with the lifetime peak unchanged. Main run 50003426183 read 164 MB mid-burst, launched into a host stall and
# overran its step limit after the launch recovery (TAL-3260).
fixture 13 0.00M 164M 2712666112
fixture 14 0.00M 574M 2712666112
fixture 15 0.00M 135M 2852126720
fixture 16 0.00M 135M 2852126720
fixture 17 0.00M 111M 2852126720
fixture 18 0.00M 111M 2852126720
echo 13 > "$work/n"
[ "$(MEMORY_SETTLE_POLL_SECONDS=10 MEMORY_SAMPLER_TEST_STEPS="$work/n" "$script" settle 600 240)" = "SimRenderServer settled after 50 s: 111 MB, lifetime peak 2720 MB" ]
echo "memory-sampler tests passed"
