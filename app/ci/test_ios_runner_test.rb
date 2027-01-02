#!/usr/bin/env ruby
# frozen_string_literal: true

require "minitest/autorun"
require "fileutils"
require "json"
require "yaml"
require "open3"
require "tmpdir"

class TestIOSRunnerTest < Minitest::Test
  WORKFLOWS = File.expand_path("../../.github/workflows", __dir__)

  def fake_tool_env(directory)
    { "BASH_ENV" => nil, "ENV" => nil, "PATH" => "#{directory}:#{ENV.fetch('PATH')}" }
  end

  def workflow_text(name) = File.read(File.join(WORKFLOWS, name), encoding: "UTF-8")
  def workflow_jobs(name) = YAML.safe_load_file(File.join(WORKFLOWS, name), aliases: true)["jobs"]

  def test_hosted_tests_skip_simulator_diagnostics_and_end_inside_their_job
    shard = workflow_jobs("app-tests.yml").fetch("app-test")
    test = shard["steps"].find { |step| step["name"] == "Test without building" }

    # Collecting a hosted simulator's diagnostics waited 600 s on every run and returned none (TAL-669); the
    # result bundle still keeps each failure's screenshots and logs.
    assert_includes(test["run"], "-collect-test-diagnostics never")
    refute_match(/on-failure|\$\{diagnostics\}/, test["run"])
    # The step's own limit ends a stuck run while the job can still upload its evidence and fail, rather than be
    # cancelled with neither (TAL-670); XCTest's per-test limit names a hung test inside it. The steps after it have
    # short limits of their own, and the failure's result bundles upload ahead of the reports.
    assert_includes(test["run"], "-test-timeouts-enabled YES")
    # A hung test fails in one minute, XCTest's shortest allowance, not its default ten (TAL-2544).
    assert_includes(test["run"], "-default-test-execution-time-allowance 60")
    # Each failing test goes out as a commit status while the job runs, since its log is unreadable until it ends
    # (TAL-673); every caller grants the permission.
    assert_includes(test["run"], 'ci/report-test-failures "${XCODEBUILD_LOG}" "$(git rev-parse HEAD)" "${FAILURE_STATUS}"')
    assert_includes(test["run"], %q(trap 'kill "${reporter}" 2>/dev/null || true' EXIT))
    assert_includes(test["run"], '[[ "${status}" != 0 ]] || ci/report-test-failures --passed "$(git rev-parse HEAD)" "${FAILURE_STATUS}"')
    # One status per shard, so a passing shard never replaces another shard's failure (TAL-1550). A selected run's and
    # a diagnostic's statuses have names of their own, so neither replaces a full run's (TAL-2390), and so do the
    # repeats' (TAL-2402).
    assert_equal("${{ inputs.diagnostic && format('App test diagnostics {0}', github.run_id) || matrix.duo && 'App native Duo test failures' || format('{0} {1}', " \
                 "inputs.hosted_lane == 'explicit' && 'App selected hosted test failures' || 'App hosted test failures', matrix.shard) }}",
                 shard["env"]["FAILURE_STATUS"])
    assert_equal("${{ github.token }}", test["env"]["GH_TOKEN"])
    assert_equal("write", shard["permissions"]["statuses"])
    assert_equal("write", workflow_jobs("ci.yml").fetch("app")["permissions"]["statuses"])
    assert_equal("write", workflow_jobs("app-main-ci.yml").fetch("app")["permissions"]["statuses"])
    # A failed run keeps CoreSimulator's log beside its result bundle, for what shut a simulator down (TAL-869).
    assert_includes(test["run"], '[[ "${status}" == 0 ]] || cp "${HOME}/Library/Logs/CoreSimulator/CoreSimulator.log" CoreSimulator.log || true')
    assert_includes(shard["steps"].find { |step| step["name"] == "Upload test results on failure" }["with"]["path"], "app/CoreSimulator.log")
    # Sized from measured shard test steps of up to 19.5 minutes (two shards), the settle wait and one
    # launch recovery (TAL-2708); a focused diagnostic's many attempts keep longer limits (TAL-2544).
    assert_equal(["${{ inputs.diagnostic && 45 || 40 }}", "${{ inputs.diagnostic && 75 || 65 }}"],
                 [test["timeout-minutes"], shard["timeout-minutes"]])
    after = shard["steps"][(shard["steps"].index(test) + 1)..].take_while { |step| step["name"] }
    assert_equal("Upload test results on failure", after.first["name"])
    after.each { |step| assert(step["timeout-minutes"].to_i.between?(1, 10), "#{step["name"]} has no short limit") }
  end

  def test_pr_ci_uses_a_unique_simulator_destination
    workflow = workflow_text("app-tests.yml")

    # CI boots the image's iPhone 17 with the pinned simulator action and builds for it by name; the native Duo shard
    # boots the Duo the pool's lease-free selection script finds or creates (TAL-1456). The local pool, leases and
    # XCTest admission only run in App tooling's own tests.
    jobs = workflow_jobs("app-tests.yml")
    boot = jobs.fetch("app-test")["steps"].find { |step| step["name"] == "Boot the simulator" }
    assert_match(%r{\Afutureware-tech/simulator-action@[0-9a-f]{40}\z}, boot["uses"])
    assert_equal(["${{ !matrix.duo && 'iPhone 17' || '' }}", "${{ !matrix.duo && 'iOS' || '' }}",
                  "${{ !matrix.duo && format('~{0}', env.IOS_SIMULATOR_OS) || '' }}", false, true, 600],
                 boot["with"].values_at("model", "os", "os_version", "erase_before_boot", "wait_for_boot", "boot_timeout_seconds"))
    assert_includes(workflow, "SIMULATOR_ID: ${{ steps.sim.outputs.udid }}")
    assert_includes(workflow, "BUILD_DESTINATION: platform=iOS Simulator,name=iPhone 17,OS=${{ env.IOS_SIMULATOR_OS }}")
    assert_equal(["Select the iPhone Duo"], jobs.fetch("app-test")["steps"].select { |step| step["run"].to_s.include?("scripts/select-ios-simulator") }.map { |step| step["name"] })
    %w[scripts/test-ios(?![-\w]) scripts/setup-ios-test-pool scripts/ios-simulator-pool(?![-\w])].each do |local|
      refute_match(Regexp.new(local), workflow)
    end
    assert_equal(1, workflow.scan('platform=iOS Simulator,id=${SIMULATOR_ID}').length)
    # Each shard runs the selection ci/hosted-test-shard prints for its entry of the plan (TAL-1550, TAL-2390).
    assert_includes(workflow, 'arguments=$(ci/hosted-test-shard args "${RUNNER_TEMP}/shard.json")')
    assert_includes(workflow, 'while IFS= read -r argument; do selection+=("${argument}"); done <<< "${arguments}"')
    # macOS's Bash 3.2 has no mapfile or readarray.
    refute_match(/mapfile|readarray/, workflow)
    assert_includes(workflow, '"${selection[@]}" \\')
    assert_includes(workflow, %q(ci/build-for-testing "${BUILD_DESTINATION}"))
    build = File.read(File.expand_path("build-for-testing", __dir__), encoding: "UTF-8")
    assert_includes(build, '-destination "${destination}"')
    refute_includes(workflow, "platform=iOS Simulator,name=${SIMULATOR_NAME}")
  end

  def test_every_workflow_selects_xcode_through_setup_xcode
    # One pin: setup-xcode selects Xcode and exports the newest installed runtime with its CI iPhone 17 as
    # IOS_SIMULATOR_OS (the step-execution test below proves the export).
    Dir[File.join(WORKFLOWS, "*.yml")].each do |path|
      refute_match(/xcode-version|XCODE_VERSION|show-sdk-version/, File.read(path, encoding: "UTF-8"), File.basename(path))
    end
  end

  def test_xcode_setup_collects_background_tasks_even_after_selection_failure
    steps = YAML.safe_load_file(File.expand_path("../../.github/actions/setup-xcode/action.yml", __dir__))["runs"]["steps"]
    start, collect = steps.first, steps.last
    assert_equal("always()", collect["if"], "An Xcode failure must still drain the setup jobs")
    assert(steps[1]["uses"].start_with?("maxim-lobanov/setup-xcode@"), "Xcode selection follows the launch directly")
    Dir.mktmpdir("setup-test") do |root|
      File.write(File.join(root, "sudo"), "#!/bin/sh\nexit 1\n")
      File.write(File.join(root, "brew"), <<~'SH')
        #!/bin/sh
        [ "$1" = --prefix ] && [ -z "$FAIL_BREW" ] || exit 2
        echo "$PREFIX"
      SH
      %w[brew sudo].each { |name| File.chmod(0o755, File.join(root, name)) }
      Dir.mkdir(File.join(root, "bin"))
      File.symlink(Open3.capture2("bash", "-c", "command -v bash").first.strip, File.join(root, "bin/bash"))
      [false, true].each do |fail_brew|
        Dir.mktmpdir("runner", root) do |temp|
          env = fake_tool_env(root).merge("RUNNER_TEMP" => temp, "PREFIX" => root, "FAIL_BREW" => fail_brew ? "1" : nil)
          run = lambda do |step, path|
            Open3.capture2e(env.merge("GITHUB_PATH" => path), "bash", "-e", "-c", step.fetch("run"),
                            chdir: File.expand_path("../..", __dir__))
          end
          log, launched = run.call(start, File.join(temp, "start-path"))
          assert(launched.success?, log)
          path = File.join(temp, "collect-path")
          log, status = run.call(collect, path)
          assert_includes(log, "::warning title=Spotlight::")
          assert_equal(!fail_brew, status.success?, log)
          if fail_brew
            assert_match(/::error.*[Bb]ash/, log)
          else
            assert_equal("#{root}/bin\n", File.read(path))
          end
        end
      end
    end
  end

  def test_xcode_setup_selects_the_newest_runtime_with_the_required_iphone
    action = YAML.safe_load_file(File.expand_path("../../.github/actions/setup-xcode/action.yml", __dir__))
    runtimes = %w[26.5 27.0 27.1 27.2 28.0].map do |version|
      { "identifier" => "com.apple.CoreSimulator.SimRuntime.iOS-#{version.tr('.', '-')}",
        "version" => version, "isAvailable" => true }
    end
    device = ->(name, available = true) { { "name" => name, "isAvailable" => available } }
    cases = [
      [{ "27.0" => [device.call("iPhone 17")], "27.1" => [device.call("iPhone Duo")] }, "27.0"],
      # Newer than the 27.1 SDK, inside its major: on the image's 27.0 runtime the runner stalled for up to an hour (TAL-3369).
      [{ "27.0" => [device.call("iPhone 17")], "27.1" => [device.call("iPhone Duo")],
         "27.2" => [device.call("iPhone 17")], "28.0" => [device.call("iPhone 17")] }, "27.2"],
      [{ "27.0" => [device.call("iPhone 17")], "27.1" => [device.call("iPhone 17", false)] }, "27.0"],
      # Release jobs run this step without a simulator, so an older major still answers it.
      [{ "26.5" => [device.call("iPhone 17")], "27.1" => [device.call("iPhone Duo")] }, "26.5"],
      [{ "27.1" => [device.call("iPhone Duo")], "28.0" => [device.call("iPhone 17")] }, nil]
    ]
    Dir.mktmpdir("xcode-runtime-test") do |root|
      File.write(File.join(root, "xcodebuild"), "#!/bin/sh\nprintf 'Xcode 27.1\\nBuild version fixture\\n'\n")
      File.write(File.join(root, "xcode-select"), "#!/bin/sh\nprintf '/fixture/Xcode/Contents/Developer\\n'\n")
      File.write(File.join(root, "xcrun"), <<~'SH')
        #!/bin/sh
        case "$*" in
          '--sdk iphoneos --show-sdk-version') printf '27.1\n' ;;
          'simctl list runtimes') printf 'Synthetic runtimes\n' ;;
          'simctl list runtimes --json') cat "$TALARIA_TEST_RUNTIMES" ;;
          'simctl list devices available --json') cat "$TALARIA_TEST_DEVICES" ;;
          *) echo "Unexpected xcrun arguments: $*" >&2; exit 1 ;;
        esac
      SH
      %w[xcodebuild xcode-select xcrun].each { |name| File.chmod(0o755, File.join(root, name)) }
      runtime_path, devices_path, env_path = %w[runtimes.json devices.json github-env].map { |name| File.join(root, name) }
      File.write(File.join(root, "xcode-start"), "1")
      runtimes.find { |runtime| runtime["version"] == "27.1" }["supportedDeviceTypes"] =
        [{ "identifier" => "com.apple.CoreSimulator.SimDeviceType.iPhone-Duo" }]
      File.write(runtime_path, JSON.generate("runtimes" => runtimes))
      cases.each do |devices, expected|
        inventory = devices.transform_keys { |version| "com.apple.CoreSimulator.SimRuntime.iOS-#{version.tr('.', '-')}" }
        File.write(devices_path, JSON.generate("devices" => inventory))
        File.write(env_path, "")
        output, errors, status = Open3.capture3(
          fake_tool_env(root).merge("RUNNER_TEMP" => root, "SELECTED" => "success", "XCODE_VERSION" => "27.1", "GITHUB_ENV" => env_path,
            "TALARIA_TEST_RUNTIMES" => runtime_path, "TALARIA_TEST_DEVICES" => devices_path),
          "bash", "-c", action["runs"]["steps"].find { |step| step.dig("env", "XCODE_VERSION") }.fetch("run")
        )
        if expected
          assert(status.success?, "#{output}\n#{errors}")
          assert_includes(File.read(env_path), "IOS_SIMULATOR_DUO_OS=27.1\n")
          assert_includes(File.read(env_path), "IOS_SIMULATOR_OS=#{expected}\n", "Select a runtime containing an available iPhone 17")
        else
          refute(status.success?, "No matching device must fail closed")
          refute_includes(File.read(env_path), "IOS_SIMULATOR_OS=")
        end
      end
    end
  end

  def test_unit_tests_never_request_real_live_activities
    # A test host that requests real Live Activities leaves them on the simulator,
    # and the next host launch there fails with "No such process" or hangs (TAL-375). The App host installs the real
    # manager; under `swift test` no hook is installed, so only hosted sources and the shared support matter (TAL-399).
    spy = /Spy\w*LiveActivityManager/
    hosted = %w[../TalariaTests/**/*.swift ../TalariaKit/Tests/TalariaKitTests/Support/**/*.swift]
    constructions = hosted.flat_map { |pattern| Dir[File.expand_path(pattern, __dir__)] }.flat_map do |path|
      source = File.read(path, encoding: "UTF-8")
      # Balanced parentheses end each call at its own closing one, whether it spans one line or several.
      source.enum_for(:scan, /^\s*(?:let \w+ = (?:\w+ \?\? )?|return )ChatViewModel(?<args>\((?:[^()]|\g<args>)*\))/).map do
        match = Regexp.last_match
        enclosing_function = source[0...match.begin(0)][/.*\bfunc .*/m].to_s.split(/\bfunc /).last.to_s
        manager = match[:args][/liveActivityManager: ([^,\n]+)/, 1]
        # A one-line construction ends the argument with the call's own closing parenthesis.
        manager = manager.delete_suffix(")") if manager && manager.count(")") > manager.count("(")
        [File.basename(path), enclosing_function, manager]
      end
    end

    assert_operator(constructions.length, :>=, 2)
    constructions.each do |file, enclosing_function, manager|
      # A nil or omitted manager resolves to the shared production manager.
      test_double = manager&.match?(/\A(?:liveActivityManager \?\? )?#{spy}\(\)\z/) ||
        (manager&.match?(/\A\w+\z/) && enclosing_function.match?(/\b#{manager}(?: = |: )#{spy}\b/))
      assert(test_double, "#{file} builds a ChatViewModel with #{manager || "the default"} Live Activity manager")
    end

    workflow = workflow_text("app-tests.yml")
    suite_step = workflow[/- name: Test without building.*?(?=\n      - name: )/m]
    # No erase between runs works around a test host's leftover state (TAL-375).
    refute_includes(suite_step, "xcrun simctl erase")
  end

  def test_hosted_tests_boot_before_waiting_for_the_build
    jobs = workflow_jobs("app-tests.yml")
    shard = jobs.fetch("app-test")
    # Test jobs queue once App build holds a runner, never beside a queued build (TAL-413), and boot their simulator
    # while it builds (TAL-380). The wait runs on Linux, so it holds no macOS slot.
    assert_equal("build-started", shard["needs"])
    started = jobs.fetch("build-started")
    assert_equal(["inputs.mode == 'hosted'", "ubuntu-latest"], started.values_at("if", "runs-on"))
    # Once the build holds a runner it plans the shards from the tested checkout and the observed demand (TAL-2390).
    assert_equal(["Wait until the build holds a macOS runner", "Plan the simulator shards"],
                 started["steps"].filter_map { |step| step["name"] if step["run"] })
    assert_equal('ci/wait-for-job "${BUILD_JOB}" 20700 "Set up job"', started["steps"][1]["run"])
    assert_equal({ "plan" => "${{ steps.plan.outputs.plan }}", "shards" => "${{ steps.plan.outputs.shards }}" }, started["outputs"])
    # The boot finishes before the build wait and download, so it competes with neither (TAL-380), and the simulator
    # is prepared in the background while the build runs and downloads (scripts/prepare-ui-simulator: the keyboard
    # introduction, TAL-668; notifications, TAL-651; a photo, TAL-633), collected right before the tests (TAL-1599).
    boot = shard["steps"].index { |step| step["name"] == "Boot the simulator" }
    # Only the shard whose tests wait on the notification server waits for it (ci/hosted-test-shard, TAL-2352).
    assert_equal(['echo "SIMULATOR_BOOTED_AT=$(date +%s)" >> "${GITHUB_ENV}"',
                  'nohup ci/memory-sampler watch "${MEMORY_LOG}" "${XCODEBUILD_LOG}" > /dev/null 2>&1 < /dev/null &',
                  'echo $! > "${RUNNER_TEMP}/memory-sampler.pid"',
                  "printf '%s' \"${SHARD_PLAN}\" > \"${RUNNER_TEMP}/shard.json\"",
                  'options=$(ci/hosted-test-shard prepare-options "${RUNNER_TEMP}/shard.json")',
                  'ci/background start simulator-prepare scripts/prepare-ui-simulator ${options} "${{ steps.sim.outputs.udid }}"'],
                 shard["steps"][boot + 1]["run"].lines.map(&:strip).reject { |line| line.start_with?("#") })
    assert_equal(["Prepare the simulator", "Wait for the build", "Download the test build", "Test without building"],
                 shard["steps"][boot + 1, 4].map { |step| step["name"] })
    # The guarded launch collects the preparation, so a simulator it could not ready gets the launch's one recovery
    # and, failing that, the runner-fault status, never a test failure (TAL-2469).
    # Both the initial launch and a recovery reboot wait out the render server's post-boot burst, at most until 450 s
    # after that boot (TAL-2705, TAL-3097), and on the native Duo shard a fresh second burst too, at most until 960 s
    # after that boot (TAL-2708).
    suite_run = shard["steps"][boot + 4]["run"]
    helpers = suite_run[/^ *(?:settle_render_server|xctest_ready)\(\) \{\n.*?^ *xctest_recover\(\) \{\n.*?^ *\}/m]
    refute_nil(helpers, "Missing xctest_ready/xctest_recover helpers in Test without building")
    assert_hosted_render_server_settle(helpers)
    assert_equal("true", shard["steps"][boot]["with"]["wait_for_boot"].to_s)
    refute(shard["steps"].any? { |step| step["name"] == "Build for testing" }, "test jobs never build")
    steps = shard["steps"].map { |step| [step["name"] || step["uses"], step] }.to_h
    # The tests launch through the guard the local runner shares, never an xcodebuild of their own (TAL-2277).
    assert_equal(0, workflow_text("app-tests.yml").scan("xcodebuild test-without-building").length)
    assert_includes(steps.fetch("Test without building")["run"], "source scripts/xctest-launch")
    # The build poll starts in the background before the setup and the boot, whose aftermath starves this runner,
    # and the step after the boot collects its result (TAL-405).
    start = shard["steps"].index { |step| step["name"] == "Start waiting for the build" }
    assert_equal("actions/checkout@v7", shard["steps"][start - 1]["uses"])
    assert_operator(start, :<, shard["steps"].index { |step| step["uses"] == "./.github/actions/setup-xcode" })
    assert_equal('ci/background start build-wait ci/wait-for-job "${BUILD_JOB}" 2700 "Upload the test build"',
                 steps.fetch("Start waiting for the build")["run"])
    assert_equal("ci/background wait build-wait", steps.fetch("Wait for the build")["run"])
  end

  def test_hosted_tests_delete_the_non_ios_simulator_runtimes_before_booting
    # CoreSimulator timed out personalizing the watchOS, tvOS and xrOS runtimes mid-run and detached the iOS runtime
    # under a running shard (TAL-2385): every other platform's runtime goes before the boot, through sudo when refused,
    # and the step waits out simctl's background deletion.
    steps = workflow_jobs("app-tests.yml").fetch("app-test")["steps"]
    names = steps.map { |step| step["name"] }
    setup = steps.index { |step| step["uses"] == "./.github/actions/setup-xcode" }
    assert_equal("Delete the other simulator runtimes", names[setup - 1], "Start cleanup before Xcode setup")
    assert_equal("Wait for runtime deletion", names[names.index("Boot the simulator") - 1])
    start = steps[setup - 1].fetch("run")
    collect = steps[names.index("Boot the simulator") - 1].fetch("run")
    runtime = lambda do |id, platform|
      { id => { "identifier" => id, "runtimeIdentifier" => "#{id}-27", "state" => "Ready",
                "platformIdentifier" => "com.apple.platform.#{platform}" } }
    end
    Dir.mktmpdir("runtime-delete-test") do |root|
      inventory, summary = File.join(root, "runtimes.json"), File.join(root, "summary.md")
      File.write(File.join(root, "sudo"), %(#!/bin/sh\n[ "$1" = -n ] && shift\nSUDO=1 exec "$@"\n))
      File.write(File.join(root, "sleep"), "#!/bin/sh\n")
      # Like simctl, a deletion returns at once and the runtime stays listed, unchanged, until a later listing. The
      # first deletion of TV brings a fresh copy, TV-COPY, under a new identifier and leaves TV listed "Unusable" until
      # it is deleted again (run 49223628422). A runtime listed in $REFUSE is deleted only as root.
      File.write(File.join(root, "xcrun"), <<~'SH')
        #!/bin/sh
        case "$*" in
          'simctl runtime list -j')
            cat "$INVENTORY"
            jq 'with_entries(select(.value.deleting | not))' "$INVENTORY" > "$INVENTORY.next" && mv "$INVENTORY.next" "$INVENTORY" ;;
          'simctl runtime list -v') jq -r 'keys[]' "$INVENTORY" ;;
          # Once the other runtimes are gone, each listing takes one line of the sequence: whether DUO is in it. It is
          # in every listing after the last line (run 53257327517 lost it right after the deletions).
          'simctl list devices available -j')
            duo=true
            if jq -e 'all(.[]; .platformIdentifier == "com.apple.platform.iphonesimulator")' "$INVENTORY" > /dev/null && [ -s "$INVENTORY.duo" ]; then
              duo=$(head -n 1 "$INVENTORY.duo")
              sed 1d "$INVENTORY.duo" > "$INVENTORY.next" && mv "$INVENTORY.next" "$INVENTORY.duo"
            fi
            jq -n --argjson duo "$duo" '{devices: {"com.apple.CoreSimulator.SimRuntime.iOS-27-2": [{udid: "PHONE"}],
              "com.apple.CoreSimulator.SimRuntime.iOS-27-1": (if $duo then [{udid: "DUO"}] else [] end)}}' ;;
          'simctl list devices') echo "DUO (unavailable, runtime profile not found)" ;;
          "simctl runtime delete $4")
            case " $REFUSE " in *" $4 "*) [ "$SUDO" = 1 ] || { echo "refused $4" >&2; exit 1; } ;; esac
            jq --arg id "$4" 'if $id == "TV" and .TV.state == "Ready"
              then .TV.state = "Unusable" | .["TV-COPY"] = (.TV + {identifier: "TV-COPY", state: "Ready"})
              else .[$id].deleting = true end' \
              "$INVENTORY" > "$INVENTORY.next" && mv "$INVENTORY.next" "$INVENTORY" ;;
          *) echo "Unexpected xcrun arguments: $*" >&2; exit 1 ;;
        esac
      SH
      %w[sudo sleep xcrun].each { |name| File.chmod(0o755, File.join(root, name)) }
      run = lambda do |refuse, sudo_works: true, duo_listed: []|
        File.write(File.join(root, "sudo"), "#!/bin/sh\nexit 1\n") unless sudo_works
        File.write(inventory, JSON.generate([runtime.call("IOS-A", "iphonesimulator"), runtime.call("WATCH", "watchsimulator"),
                                             runtime.call("TV", "appletvsimulator"), runtime.call("IOS-B", "iphonesimulator"),
                                             runtime.call("XR", "xrsimulator")].reduce(:merge)))
        File.write(summary, "")
        File.write("#{inventory}.duo", duo_listed.map { |listed| "#{listed}\n" }.join)
        Dir.mktmpdir("runner", root) do |temp|
          env = fake_tool_env(root).merge("INVENTORY" => inventory, "REFUSE" => refuse, "RUNNER_TEMP" => temp,
                                          "TALARIA_RUNTIME_READS" => "9")
          # A step's summary is collected as it returns. Only the wait step can publish the finished inventory.
          app = File.expand_path("..", __dir__)
          log, error, launched = Open3.capture3(env.merge("GITHUB_STEP_SUMMARY" => File.join(temp, "start")),
                                                "bash", "-ec", start, chdir: app)
          assert(launched.success?, "#{log}\n#{error}")
          Open3.capture3(env.merge("GITHUB_STEP_SUMMARY" => summary), "bash", "-ec", collect, chdir: app)
        end
      end
      output, errors, status = run.call("TV XR")
      assert(status.success?, "#{output}\n#{errors}")
      assert_equal(%w[IOS-A IOS-B], JSON.parse(File.read(inventory)).keys.sort)
      assert_equal("### Simulator runtimes\n```\nIOS-A\nIOS-B\n```\n", File.read(summary))
      # CoreSimulator can drop an iOS runtime's devices while it finishes the deletions, and the boot action reads the
      # list once. One good listing can still precede the loss, so the step returns only after two in a row hold every
      # device listed before the deletions.
      output, errors, status = run.call("", duo_listed: [true, false, true, true])
      assert(status.success?, "#{output}\n#{errors}")
      assert_empty(File.read("#{inventory}.duo"), "The step returned before the iPhone Duo was back in two listings in a row")
      output, _, status = run.call("", duo_listed: [false] * 99)
      refute(status.success?, "A device that never returns must fail before the boot")
      assert_includes(output, "::error::iOS simulators did not stay available after the runtime deletion, missing at the last read: DUO")
      assert_includes(output, "DUO (unavailable, runtime profile not found)")
      # Nor does one good listing at the read limit stand for two.
      output, _, status = run.call("", duo_listed: [false, true] * 99)
      refute(status.success?, "A device that comes and goes must fail before the boot")
      assert_includes(output, "missing at the last read: none")
      # A runtime that stays even through sudo fails the job before the boot.
      output, _, status = run.call("WATCH TV", sudo_works: false)
      refute(status.success?)
      assert_includes(output, "::error::Non-iOS simulator runtimes remain: WATCH WATCH-27 Ready; TV TV-27 Ready")
    end
  end

  def test_hosted_tests_record_memory_on_every_run
    # A hosted runner once swapped until every query timed out (TAL-419); every run keeps its memory samples from right
    # after simulator boot so boot-time bursts are observed continuously (TAL-3517).
    steps = workflow_jobs("app-tests.yml").fetch("app-test")["steps"].map { |step| [step["name"], step] }.to_h
    prepare = steps.fetch("Prepare the simulator")["run"]
    suite = steps.fetch("Test without building")["run"]
    assert_includes(prepare, 'nohup ci/memory-sampler watch "${MEMORY_LOG}" "${XCODEBUILD_LOG}"')
    refute_includes(suite, "ci/memory-sampler watch")
    assert_includes(suite, "set -euo pipefail")
    assert_includes(suite, 'echo "- Render-server settle: ${settle_seconds}s"')
    assert_includes(suite, 'echo "- Test without building: ${duration_seconds}s"')
    assert_includes(suite, 'ci/hosted-test-shard warmup-scopes "${RUNNER_TEMP}/shard.json" > .codex-tmp/xctest/warmup-scopes')
    assert_includes(suite, 'xctest_launch "${RESULT_BUNDLE_PATH}" "${XCODEBUILD_LOG}"')
    assert_includes(suite, '-parallel-testing-enabled NO || status=$?')
    report, upload = steps.values_at("Report memory", "Upload memory samples")
    assert_equal(["always()"] * 2, [report, upload].map { |step| step["if"] })
    assert_includes(report["run"], 'ci/memory-sampler summary "${MEMORY_LOG}" | tee -a "${GITHUB_STEP_SUMMARY}"')
    assert_includes(report["run"], 'ci/memory-sampler burst-logs "${MEMORY_LOG}"')
    assert_equal(["app/${{ env.MEMORY_LOG }}", "app/memory-burst/"], upload["with"]["path"].lines(chomp: true))
  end

  def test_package_tests_run_without_a_simulator_in_each_mode
    jobs = workflow_jobs("app-tests.yml")
    package, build = jobs.fetch("package-test"), jobs.fetch("app-build")
    action = YAML.safe_load_file(File.expand_path("../../.github/actions/app-package-tests/action.yml", __dir__), aliases: true)
    # TalariaKit's tests run with `swift test` on hosted macOS: no simulator, no app host (TAL-399). In hosted mode they
    # run on the build's runner after its upload, whatever the build's result, so the build job and four hosted test
    # shards are the five macOS jobs and the shards' download never waits on them (TAL-1891). Build and contracts modes
    # run them in their own job, from the start (TAL-1896), and so does a selective or repeat-only hosted run, whose few
    # shards leave slots for it (TAL-2402).
    assert_nil(package["needs"], "The package tests start beside a build-mode build")
    assert_equal("(inputs.mode != 'hosted' || inputs.hosted_lane != 'full') && inputs.package_tests", package["if"])
    # An explicit lane runs only its identifiers, and the job that runs them takes a name no full suite carries, so a
    # subset never reports as the suite (TAL-2390).
    assert_equal("${{ inputs.package_lane == 'explicit' && 'App selected package tests' || 'App package tests' }}", package["name"])
    selected_build = "${{ inputs.mode == 'hosted' && inputs.hosted_lane == 'full' && inputs.package_lane == 'explicit' && 'App build and selected package tests' || 'App build' }}"
    assert_equal([selected_build] * 2, [build["name"], YAML.safe_load_file(File.join(WORKFLOWS, "app-tests.yml"), aliases: true)["env"]["BUILD_JOB"]])
    build_names = build["steps"].map { |step| step["name"] || step["uses"] }
    assert_equal("Upload the test build", build_names[-2], "The shards' download must never wait on the package tests")
    # A diagnostic run leaves them out.
    assert_equal("${{ !cancelled() && inputs.mode == 'hosted' && inputs.hosted_lane == 'full' && inputs.package_tests }}", build["steps"].last["if"])
    [build["steps"].last, package["steps"].last].each do |caller|
      assert_equal("./.github/actions/app-package-tests", caller["uses"])
      # Each failing test posts as a commit status while it runs (TAL-2395).
      assert_equal({ "plan" => "${{ inputs.package_lane == 'explicit' && inputs.plan || '' }}",
                     "failure_status" => "${{ inputs.package_lane == 'explicit' && 'App selected package test failures' || 'App package test failures' }}" },
                   caller["with"])
    end
    [build, package].each { |job| assert_equal("write", job["permissions"]["statuses"], "The package tests post failing tests") }
    assert_equal({"type" => "boolean", "default" => true},
                 YAML.safe_load_file(File.join(WORKFLOWS, "app-tests.yml"), aliases: true)[true]["workflow_call"]["inputs"]["package_tests"])
    assert_equal("xcode-27", package["runs-on"])
    refute_match(/simulator|xcodebuild/i, action["runs"]["steps"].to_yaml)
    steps = action["runs"]["steps"].map { |step| [step["name"], step] }.to_h
    names = steps.keys
    assert_equal(["actions/checkout@v7", "./.github/actions/setup-xcode"], package["steps"][0, 2].map { |step| step["uses"] })
    [build, package].each do |job|
      checkout = job["steps"].first
      assert_equal(0, checkout.dig("with", "fetch-depth"), "#{job["name"]} needs commit history for mtime normalization")
      assert_equal("blob:none", checkout.dig("with", "filter"), "#{job["name"]} should avoid fetching historical blobs")
    end
    # Two-tier SwiftPM caching (TAL-3516): checkouts/repositories keyed on Xcode + Package.resolved, and build products
    # keyed on Xcode + Package.resolved + Swift sources with a restore-keys prefix.
    checkouts_cache = steps.fetch("Restore SwiftPM checkouts")
    assert_equal("actions/cache@v6", checkouts_cache["uses"])
    %w[app/TalariaKit/.build/checkouts app/TalariaKit/.build/repositories app/TalariaKit/.build/workspace-state.json]
      .each { |path| assert_includes(checkouts_cache.dig("with", "path"), path) }
    ["runner.os", "steps.cache-env.outputs.xcode", "hashFiles('app/TalariaKit/Package.resolved')"]
      .each { |part| assert_includes(checkouts_cache.dig("with", "key"), part) }
    build_cache = steps.fetch("Restore SwiftPM build products")
    assert_equal("actions/cache@v6", build_cache["uses"])
    %w[app/TalariaKit/.build/out app/TalariaKit/.build/arm64-apple-macosx/debug !app/TalariaKit/.build/**/codecov !app/TalariaKit/.build/**/*.profraw]
      .each { |path| assert_includes(build_cache.dig("with", "path"), path) }
    ["runner.os", "steps.cache-env.outputs.xcode", "hashFiles('app/TalariaKit/Package.resolved')",
     "hashFiles('app/TalariaKit/Package.swift', 'app/TalariaKit/Sources/**/*.swift', 'app/TalariaKit/Tests/**/*.swift')"]
      .each { |part| assert_includes(build_cache.dig("with", "key"), part) }
    ["runner.os", "steps.cache-env.outputs.xcode", "hashFiles('app/TalariaKit/Package.resolved')"]
      .each { |part| assert_includes(build_cache.dig("with", "restore-keys"), part) }
    assert_equal(["Prepare SwiftPM cache", "Restore SwiftPM checkouts", "Restore SwiftPM build products",
                  "Build the package tests", "Test the package"], names.first(5))
    # Web's recorded responses are a committed fixture, so nothing waits between the build and the tests (TAL-3626).
    assert_equal(names.index("Build the package tests") + 1, names.index("Test the package"))
    assert_includes(steps.fetch("Build the package tests")["run"], "--only-use-versions-from-resolved-file")
    assert_includes(steps.fetch("Build the package tests")["run"], "GITHUB_STEP_SUMMARY")
    assert_includes(steps.fetch("Report coverage")["run"], "codecov")
    # A failed test run still reports its coverage, in either job.
    ["Report coverage", "Upload coverage"].each { |name| assert_equal("${{ !cancelled() }}", steps.fetch(name)["if"]) }
    # "Re-run failed jobs" keeps an earlier build, so a shard awaits the newest attempt at or before its own.
    waiter = File.read(File.expand_path("wait-for-job", __dir__), encoding: "UTF-8")
    ["filter=all", ".run_attempt <= ($ENV.GITHUB_RUN_ATTEMPT | tonumber)", "(.name == $ENV.WAIT_JOB_NAME or"]
      .each { |required| assert_includes(waiter, required) }
    assert_includes(steps.fetch("Test the package")["run"], "swift test --package-path TalariaKit --skip-build --enable-code-coverage")
    assert_includes(steps.fetch("Test the package")["run"], "ci/hosted-test-shard check")
  end

  def test_prepare_swiftpm_cache_reads_xcode_version_and_normalizes_mtimes
    action = YAML.safe_load_file(File.expand_path("../../.github/actions/app-package-tests/action.yml", __dir__), aliases: true)
    step = action["runs"]["steps"].find { |candidate| candidate["name"] == "Prepare SwiftPM cache" }
    refute_nil(step, "Missing Prepare SwiftPM cache step")
    Dir.mktmpdir("swiftpm-cache-prep") do |root|
      repo = File.join(root, "repo")
      Dir.mkdir(repo)
      git = lambda do |*args, ts: nil|
        env = ts ? { "GIT_AUTHOR_DATE" => "@#{ts} +0000", "GIT_COMMITTER_DATE" => "@#{ts} +0000" } : {}
        output, status = Open3.capture2e(
          env, "git", "-c", "user.name=Fixture", "-c", "user.email=fixture@example.com", *args, chdir: repo
        )
        assert(status.success?, "git #{args.join(' ')} failed:\n#{output}")
      end
      git.call("init", "-b", "main")
      File.write(File.join(repo, "README.md"), "root\n")
      Dir.mkdir(File.join(repo, "app"))
      Dir.mkdir(File.join(repo, "app/TalariaKit"))
      File.write(File.join(repo, "app/TalariaKit/Base.swift"), "let base = 1\n")
      File.write(File.join(repo, "app/TalariaKit/Shared.swift"), "let shared = 1\n")
      git.call("add", ".")
      git.call("commit", "-m", "initial", ts: 1_700_000_100)

      git.call("checkout", "-b", "feature")
      File.write(File.join(repo, "app/TalariaKit/Feature.swift"), "let feature = 1\n")
      File.write(File.join(repo, "app/TalariaKit/Shared.swift"), "let shared = 2\n")
      git.call("add", ".")
      git.call("commit", "-m", "feature edit", ts: 1_700_000_200)

      git.call("checkout", "main")
      File.write(File.join(repo, "app/TalariaKit/MainOnly.swift"), "let mainOnly = 1\n")
      File.write(File.join(repo, "app/TalariaKit/Shared.swift"), "let shared = 3\n")
      git.call("add", ".")
      git.call("commit", "-m", "main edit", ts: 1_700_000_300)

      # Simulate a PR merge commit with an unchanged base file, a clean PR file, and a conflict-resolved file.
      _, merge_status = Open3.capture2e("git", "-c", "user.name=Fixture", "-c", "user.email=fixture@example.com",
                                        "merge", "--no-commit", "--no-ff", "feature", chdir: repo)
      refute(merge_status.success?, "Expected merge conflict on Shared.swift")
      File.write(File.join(repo, "app/TalariaKit/Shared.swift"), "let shared = 4\n")
      git.call("add", "app/TalariaKit/Shared.swift")
      git.call("commit", "-m", "merge feature", ts: 1_700_000_400)

      # Set every file's mtime to a single fresh checkout timestamp before running the step.
      %w[Base.swift MainOnly.swift Feature.swift Shared.swift].each do |name|
        File.utime(1_800_000_000, 1_800_000_000, File.join(repo, "app/TalariaKit", name))
      end

      dev_dir = File.join(root, "Xcode.app/Contents/Developer")
      FileUtils.mkdir_p(dev_dir)
      File.write(File.join(root, "Xcode.app/Contents/version.plist"), <<~XML)
        <?xml version="1.0" encoding="UTF-8"?>
        <!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
        <plist version="1.0"><dict>
          <key>CFBundleShortVersionString</key><string>27.1</string>
          <key>ProductBuildVersion</key><string>27A9275</string>
        </dict></plist>
      XML
      bin = File.join(root, "bin")
      Dir.mkdir(bin)
      File.write(File.join(bin, "xcode-select"), "#!/bin/sh\nprintf '%s\\n' \"$FAKE_DEVELOPER_DIR\"\n")
      File.chmod(0o755, File.join(bin, "xcode-select"))
      output_path = File.join(root, "github-output")
      File.write(output_path, "")
      output, status = Open3.capture2e(
        fake_tool_env(bin).merge("DEVELOPER_DIR" => nil, "FAKE_DEVELOPER_DIR" => dev_dir, "GITHUB_OUTPUT" => output_path),
        "bash", "-c", step.fetch("run"), chdir: repo
      )
      assert(status.success?, output)
      assert_includes(File.read(output_path), "xcode=27.1-27A9275\n")
      assert_equal(1_700_000_100, File.mtime(File.join(repo, "app/TalariaKit/Base.swift")).to_i)
      assert_equal(1_700_000_300, File.mtime(File.join(repo, "app/TalariaKit/MainOnly.swift")).to_i)
      assert_equal(1_700_000_200, File.mtime(File.join(repo, "app/TalariaKit/Feature.swift")).to_i)
      assert_equal(1_700_000_400, File.mtime(File.join(repo, "app/TalariaKit/Shared.swift")).to_i)
    end
  end

  def test_package_pins_match_the_app
    # `swift test` resolves from TalariaKit's own Package.resolved; it must build the revisions the App ships.
    pins = lambda do |path|
      JSON.parse(File.read(File.expand_path(path, __dir__))).fetch("pins").to_h { |pin| [pin["identity"], pin["state"]] }
    end
    package = pins.call("../TalariaKit/Package.resolved")
    app = pins.call("../Talaria.xcodeproj/project.xcworkspace/xcshareddata/swiftpm/Package.resolved")
    refute_empty(package)
    package.each { |identity, state| assert_equal(app.fetch(identity), state, identity) }
  end

  def test_hosted_mode_runs_the_hosted_tests_in_one_worker_without_clones
    workflow = workflow_text("app-tests.yml")

    # Every run uses one worker on the job's own booted simulator: clones took minutes to boot on hosted runners.
    assert_equal(1, workflow.scan("-parallel-testing-enabled NO").length)
    refute_match(/parallel-testing-enabled YES|parallel-testing-worker-count|test_workers|build_cache|COMPILATION_CACHE|xcode-cache/, workflow)
    refute_match(/COMPILATION_CACHE|build-cache/, File.read(File.expand_path("build-for-testing", __dir__), encoding: "UTF-8"))
    # Hosted mode runs the package tests, the App build for testing and the simulator-hosted unit tests.
    app_tests = YAML.safe_load_file(File.join(WORKFLOWS, "app-tests.yml"), aliases: true)
    assert_equal(%w[mode ref package_tests package_lane hosted_lane plan changed_files repetitions diagnostic],
                 app_tests[true]["workflow_call"]["inputs"].keys)
    jobs = app_tests["jobs"]
    shard = jobs.fetch("app-test")
    # One to four simulator jobs share the one build, each running the classes "App build started" planned for it;
    # every shard runs to the end. A full run keeps the full-suite names; an explicit lane's are its own (TAL-2390).
    # Someone waits for a pull request, so it keeps every shard at once (256 is GitHub's largest matrix). Any other run
    # leaves macOS slots for pull requests (TAL-3641).
    assert_equal({ "fail-fast" => false, "max-parallel" => "${{ github.event_name == 'pull_request' && 256 || 2 }}",
                   "matrix" => { "include" => "${{ fromJSON(needs.build-started.outputs.shards) }}" } }, shard["strategy"])
    # The repeat shard runs a pull request's added and changed tests under its own name (TAL-2402), and so does the
    # native Duo shard (TAL-1456).
    assert_equal("${{ matrix.duo && 'App native Duo tests' || format('{0} {1}', inputs.hosted_lane == 'explicit' && 'App selected hosted tests' || 'App hosted tests', matrix.shard) }}",
                 shard["name"])
    # The native Duo shard boots the Duo the pool's selection script finds or creates; without a compatible runtime it
    # records its skip reason as its receipt and runs no simulator step (TAL-1456).
    steps = shard["steps"].map { |step| [step["name"] || step["uses"], step] }.to_h
    select_duo = steps.fetch("Select the iPhone Duo")
    assert_equal("matrix.duo", select_duo["if"])
    Dir.mktmpdir("duo-skip") do |root|
      env = { "BASH_ENV" => nil, "ENV" => nil, "IOS_SIMULATOR_DUO_OS" => "", "SHARD" => "4",
              "GITHUB_ENV" => File.join(root, "env"), "GITHUB_STEP_SUMMARY" => File.join(root, "summary") }
      output, status = Open3.capture2e(env, "bash", "-ec", select_duo.fetch("run"), chdir: root)
      assert(status.success?, output)
      assert_includes(File.read(env["GITHUB_ENV"]), "DUO_SKIPPED=1")
      assert_includes(File.read(File.join(root, "hosted-cases/shard-4.skipped")), "no simulator runtime")
    end
    assert_includes(select_duo["run"], "scripts/select-ios-simulator")
    assert_equal("${{ steps.duo.outputs.udid }}", steps.fetch("Boot the simulator")["with"]["udid"])
    ["Wait for runtime deletion", "Boot the simulator", "Prepare the simulator", "Wait for the build", "Download the test build", "Test without building",
     "Hold each test inside the run-time budget"].each { |name| assert_equal("env.DUO_SKIPPED != '1'", steps.fetch(name)["if"], name) }
    assert_includes(steps.fetch("Test without building")["run"], 'ci/hosted-test-shard native "${RUNNER_TEMP}/shard.json"')
    shard["steps"].select { |step| step["uses"].to_s.start_with?("actions/upload-artifact@") }.each do |upload|
      assert_match(/-\$\{\{ matrix\.shard \}\}\z/, upload["with"]["name"], "shards overwrite each other's #{upload["name"]}")
    end
    # "App hosted tests" is the suite's one result: every shard passed and every planned
    # identifier ran exactly once. A selected run's gate is the same job under its own name, "App selected hosted tests".
    gate = jobs.fetch("app-test-gate")
    assert_equal(["${{ inputs.hosted_lane == 'explicit' && 'App selected hosted tests' || 'App hosted tests' }}",
                  %w[build-started app-test],
                  "inputs.mode == 'hosted' && (inputs.hosted_lane == 'full' || inputs.hosted_lane == 'explicit')", "ubuntu-latest"],
                 gate.values_at("name", "needs", "if", "runs-on"))
    assert_equal("app-hosted-cases-*", gate["steps"].find { |step| step["uses"].to_s.start_with?("actions/download-artifact@") }["with"]["pattern"])
    assert_includes(gate["steps"].last["run"], "set -euo pipefail")
    assert_includes(gate["steps"].last["run"], 'ci/hosted-test-shard check "${RUNNER_TEMP}/shards.json" "${RUNNER_TEMP}/hosted-cases"')
    # Only hosted mode has hosted tests, and the package tests run their contract classes in every mode.
    ["build-started", "app-test"].each { |name| assert_equal("inputs.mode == 'hosted'", jobs.fetch(name)["if"], name) }
    # build mode's build is the same job with nothing for shards to download.
    assert_equal("inputs.mode != 'contracts'", jobs.fetch("app-build")["if"])
    assert_nil(jobs.fetch("app-build")["needs"])
    refute(jobs.key?("app-build-only"), "One job per build")
    # Hosted mode packages and uploads its build for the shards; the build itself always runs to the end.
    build_steps = jobs.fetch("app-build")["steps"].map { |step| [step["name"] || step["uses"], step] }.to_h
    assert_equal('ci/build-for-testing "${BUILD_DESTINATION}"', build_steps.fetch("Build for testing")["run"])
    assert_equal(["inputs.mode == 'hosted'"] * 2, build_steps.values_at("Package the test build", "Upload the test build").map { |step| step["if"] })
    assert_includes(build_steps.fetch("Package the test build")["run"], "Products/*.xctestrun Products/Debug-iphonesimulator/Talaria.app")
    # The artifact is a zstd-compressed tar (TAL-3516): every shard unpacks the file the build wrote, and the upload
    # does not compress it again.
    archive = "app-build.tar.zst"
    package_run = build_steps.fetch("Package the test build")["run"]
    download_run = shard["steps"].find { |step| step["name"] == "Download the test build" }["run"]
    assert_includes(package_run, archive)
    assert_includes(package_run, "zstd -9 -T0")
    assert_includes(package_run, "command -v zstd")
    assert_equal("${{ runner.temp }}/#{archive}", build_steps.fetch("Upload the test build")["with"]["path"])
    assert_equal(0, build_steps.fetch("Upload the test build")["with"]["compression-level"])
    assert_includes(download_run, "command -v zstd")
    assert_includes(download_run, %(tar -C Build -xf "${RUNNER_TEMP}/#{archive}"))
    # The package checkouts restore from a cache keyed on both pinned graphs; the rest of DerivedData never does, since
    # a fresh checkout's mtimes rebuild everything (TAL-1891).
    packages = jobs.fetch("app-build")["steps"].find { |step| step["uses"].to_s.start_with?("actions/cache@") }
    assert_equal("app/DerivedData/SourcePackages", packages["with"]["path"])
    ["app/Talaria.xcodeproj/project.xcworkspace/xcshareddata/swiftpm/Package.resolved", "app/TalariaKit/Package.resolved"]
      .each { |resolved| assert_includes(packages["with"]["key"], resolved) }
    assert_equal("app-test-build", app_tests["env"]["BUILD_ARTIFACT"])
    test = shard["steps"].find { |step| step["name"] == "Test without building" }["run"]
    assert_equal(false, shard["steps"].find { |step| step["name"] == "Boot the simulator" }["with"]["shutdown_after_job"])
    # A failing run still reports, and the step still fails.
    assert_includes(test, '-parallel-testing-enabled NO || status=$?')
    assert_match(/exit "\$\{status\}"\n\z/, test)
    # The router picks the hosted lane before the workflow dispatches App jobs.
    # An empty hosted lane builds without invoking the simulator jobs.
    # Main pushes run App tests in app-main-ci.yml instead of ci.yml (TAL-3640).
    app = workflow_jobs("ci.yml").fetch("app")
    app_main = workflow_jobs("app-main-ci.yml").fetch("app")
    assert_equal("./.github/workflows/app-tests.yml", app["uses"])
    assert_equal("./.github/workflows/app-tests.yml", app_main["uses"])
    # The Linux contract probe alone, a Web change that alters no response, starts no Mac (TAL-3626).
    assert_equal("${{ !cancelled() && github.event_name != 'push' && (needs.changes.result != 'success' || needs.changes.outputs.app != 'false' || needs.changes.outputs.contract_decode != 'false') }}",
                 app["if"])
    assert_equal("${{ !cancelled() && (needs.changes.result != 'success' || needs.changes.outputs.app != 'false' || needs.changes.outputs.contract_decode != 'false') }}",
                 app_main["if"])
    [app, app_main].each do |caller|
      assert_equal("${{ (needs.changes.result != 'success' || needs.changes.outputs.app != 'false') && (needs.changes.outputs.app_hosted != 'empty' && 'hosted' || 'build') || 'contracts' }}",
                   caller["with"]["mode"])
      assert_equal(["${{ needs.changes.result != 'success' || needs.changes.outputs.app_package != 'empty' }}",
                    "${{ needs.changes.result == 'success' && needs.changes.outputs.app_package || 'full' }}",
                    "${{ needs.changes.result == 'success' && needs.changes.outputs.app_hosted || 'full' }}",
                    "${{ needs.changes.result == 'success' && needs.changes.outputs.app_plan || '' }}"],
                   caller["with"].values_at("package_tests", "package_lane", "hosted_lane", "plan"))
    end
    # Every run keeps the hosted tests' performance budget measurements.
    assert_includes(workflow, "scripts/report-performance-metrics")
    reporter = File.read(File.expand_path("../scripts/report-performance-metrics", __dir__), encoding: "UTF-8")
    assert_includes(reporter, '"xcresulttool", "get", "test-results", "metrics"')
  end

  private

  def assert_hosted_render_server_settle(helpers)
    Dir.mktmpdir("hosted-settle-test") do |root|
      bin, ci_dir, scripts_dir, temp_dir, home_dir = %w[bin ci scripts temp home].map { |name| File.join(root, name) }
      [bin, ci_dir, scripts_dir, temp_dir, home_dir].each { |dir| Dir.mkdir(dir) }
      clock, log = File.join(root, "clock"), File.join(root, "events.log")
      File.write(File.join(bin, "date"), <<~'SH')
        #!/bin/sh
        if [ "$1" = "+%s" ]; then cat "$CLOCK"; else /bin/date "$@"; fi
      SH
      File.write(File.join(bin, "pkill"), "#!/bin/sh\necho \"pkill $*\" >> \"$LOG\"\n")
      File.write(File.join(bin, "xcrun"), <<~'SH')
        #!/bin/sh
        echo "xcrun $*" >> "$LOG"
        if [ "$1" = "simctl" ] && [ "$2" = "bootstatus" ]; then
          echo 1600 > "$CLOCK"
        fi
      SH
      File.write(File.join(ci_dir, "background"), "#!/bin/sh\necho \"background $*\" >> \"$LOG\"\n")
      File.write(File.join(ci_dir, "hosted-test-shard"), "#!/bin/sh\necho --no-notifications\n")
      File.write(File.join(ci_dir, "memory-sampler"), <<~'SH')
        #!/bin/sh
        echo "memory-sampler $*" >> "$LOG"
        now=$(cat "$CLOCK")
        echo $((now + 50)) > "$CLOCK"
      SH
      File.write(File.join(scripts_dir, "prepare-ui-simulator"), <<~'SH')
        #!/bin/sh
        echo "prepare $*" >> "$LOG"
        if [ "${PREPARE_FAIL:-0}" = 1 ]; then exit 17; fi
        now=$(cat "$CLOCK")
        echo $((now + 40)) > "$CLOCK"
      SH
      [File.join(bin, "date"), File.join(bin, "pkill"), File.join(bin, "xcrun"),
       File.join(ci_dir, "background"), File.join(ci_dir, "hosted-test-shard"),
       File.join(ci_dir, "memory-sampler"), File.join(scripts_dir, "prepare-ui-simulator")].each { |p| File.chmod(0o755, p) }

      run = lambda do |duo:, initial_clock:, command:, env: {}, planned_tests: 40, expect_success: true|
        File.write(File.join(temp_dir, "shard.json"), JSON.generate("duo" => duo, "planned_tests" => planned_tests))
        File.write(clock, "#{initial_clock}\n")
        File.write(log, "")
        script = <<~SH
          set -euo pipefail
          SIMULATOR_BOOTED_AT=1000
          simulator_id=SIM-1
          start_seconds=10
          settle_seconds=0
          #{helpers}
          #{command}
          printf 'BOOTED_AT=%s START_SECONDS=%s SETTLE_SECONDS=%s\n' "$SIMULATOR_BOOTED_AT" "$start_seconds" "$settle_seconds"
        SH
        output, errors, status = Open3.capture3(
          fake_tool_env(bin).merge("HOME" => home_dir, "RUNNER_TEMP" => temp_dir,
            "CLOCK" => clock, "LOG" => log).merge(env),
          "bash", "-c", script, chdir: root
        )
        assert_equal(expect_success, status.success?, "#{command} (duo=#{duo}) status=#{status.exitstatus}:\n#{output}\n#{errors}")
        [File.read(log).lines.map(&:strip), output.strip]
      end

      events, state = run.call(duo: false, initial_clock: 1100, command: "xctest_ready")
      assert_equal(["background wait simulator-prepare", "memory-sampler settle 350 140"], events)
      assert_equal("BOOTED_AT=1000 START_SECONDS=10 SETTLE_SECONDS=50", state)

      # Recovery reboots the simulator long after the initial boot (1500 > 1000 + 450); it must anchor the adaptive
      # settle window to the recovery boot (1600) after prepare finishes (1640) and record settle_seconds separately.
      events, state = run.call(duo: false, initial_clock: 1500, command: "xctest_recover")
      assert_includes(events, "prepare --no-notifications SIM-1")
      assert_equal(["memory-sampler settle 410 200"], events.select { |line| line.start_with?("memory-sampler ") })
      assert_operator(events.index("prepare --no-notifications SIM-1"), :<, events.index("memory-sampler settle 410 200"))
      assert_equal("BOOTED_AT=1600 START_SECONDS=10 SETTLE_SECONDS=50", state)

      # The native Duo shard uses the same single adaptive settle pass (no redundant second 960 s fresh wait, TAL-3517).
      events, state = run.call(duo: true, initial_clock: 1100, command: "xctest_ready")
      assert_equal(["background wait simulator-prepare", "memory-sampler settle 350 140"], events)
      assert_equal("BOOTED_AT=1000 START_SECONDS=10 SETTLE_SECONDS=50", state)

      events, state = run.call(duo: true, initial_clock: 1500, command: "xctest_recover")
      assert_equal(["memory-sampler settle 410 200"],
                   events.select { |line| line.start_with?("memory-sampler ") })
      assert_equal("BOOTED_AT=1600 START_SECONDS=10 SETTLE_SECONDS=50", state)

      # Small selective runs (explicit lane with <= 15 planned tests) use selective settle mode; larger explicit runs
      # keep the full adaptive gate (TAL-3517).
      events, state = run.call(duo: false, initial_clock: 1100, command: "xctest_ready",
                               env: { "HOSTED_LANE" => "explicit" }, planned_tests: 15)
      assert_equal(["background wait simulator-prepare", "memory-sampler settle 180 selective"], events)
      assert_equal("BOOTED_AT=1000 START_SECONDS=10 SETTLE_SECONDS=50", state)

      events, state = run.call(duo: false, initial_clock: 1100, command: "xctest_ready",
                               env: { "HOSTED_LANE" => "explicit" }, planned_tests: 16)
      assert_equal(["background wait simulator-prepare", "memory-sampler settle 350 140"], events)
      assert_equal("BOOTED_AT=1000 START_SECONDS=10 SETTLE_SECONDS=50", state)

      # xctest-launch calls xctest_recover inside `||`, where `set -e` is disabled; a failed prepare must still fail recovery.
      events, _ = run.call(duo: false, initial_clock: 1500, command: "xctest_recover || exit $?",
                           env: { "PREPARE_FAIL" => "1" }, expect_success: false)
      assert_empty(events.select { |line| line.start_with?("memory-sampler ") })
    end
  end
end
