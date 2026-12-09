# Scheduled jobs (the Tasks panel)

The **Tasks** panel creates and edits the agent's cron jobs. A job is a schedule
plus a payload: a prompt the agent runs, a script the scheduler runs, or both.
This page covers the job controls, and in particular the **Advanced** section,
whose options interact with each other in ways the form hints only summarize.

Jobs are stored by Hermes Agent, not the WebUI, and run in the agent's
scheduler. The WebUI is one of three front ends for the same job records — the
others are `hermes cron ...` on the CLI and the agent's own `cronjob` tool — so
a job created here is editable from any of them.

## The primary fields

| Field | Meaning |
| --- | --- |
| **Name** | Optional label. Defaults to the start of the prompt. |
| **Schedule** | A preset (hourly/daily/weekdays/weekly/monthly) or a raw cron expression. Duration forms like `30m` run **once** and then delete the job; use `every 30m` for a recurring one. Times are server time. |
| **Prompt** | What the agent runs. It must be self-contained — a job runs in a fresh session with no chat history. |
| **Deliver output to** | Where the output is posted. `Local` saves it without delivering. `Hermes Inbox` files each run into the profile's Hermes Inbox, listed when the profile's Agent supports it. |
| **Profile** | Which agent profile stores and runs the new job. To change it later, duplicate the task in the new profile and delete the old task. |
| **Model** | Pin a provider/model, or leave on Default to follow the profile at run time. |
| **Notify on success** | Whether a successful run adds a completion notification and unread marker (default on). |
| **Notify on failure** | Whether a failed or stopped run adds a completion notification and unread marker (default on). |
| **Completion toasts** | Whether this task's notifications raise a toast in the WebUI. |
| **Skills** | Skills loaded before the prompt. Fixed at creation. |

Choosing another profile stores the job there so scheduled and manual runs use
that profile's credentials, configuration, skills and terminal policy. The
profile that created the job can still see and manage it. If no model/provider
pair is supplied for an explicitly selected profile, the empty fields are pinned
to that profile's main model at creation. A profile with no main model refuses
agent-job creation; script-only jobs do not need a model.

The profiles a login may choose follow the same scope as Kanban assignees
(`executionProfileScope` in `web/packages/server/src/api/automation-router.ts`).
A login bound to one profile may only choose that profile. The server owner and
any other login may choose the active profile or, unless isolated profile mode
is on, another visible profile. Create, update and the editor's context-source lookup
refuse any other profile with `403 Execution profile is not accessible`.

Jobs created before this behavior are not moved automatically. If a legacy job's
selected profile differs from its store, recreate it in the intended execution
profile. Web refuses manual run and resume for that mismatch; pause and delete
remain available. Existing Agent schedules are unchanged until recreated.

Run now takes the Agent's own run-now claim, so a gateway tick or another Web
server cannot run the same job at the same time. A paused, turned-off or
finished job takes no such claim, and Run now never resumes a schedule to run
it: the sidecar refuses `cron.run` with `cron_not_runnable` and the reason
(`paused`, `disabled` or `terminal`), and the server answers `409`. Each listed
job carries `can_run_now` and `run_now_refusal`; Web shows Run now and the
needs-attention banner's Run once now disabled with that reason. Resume the job
first to run it.

A profile that a plugin runs elsewhere (Agent 0.23.4 or later marks it under
`profiles_run_elsewhere/` in the Hermes root) is never run on this host. Run now
asks the Agent's own run-elsewhere check for the job's store and execution
profile, and for a retained manual run's recorded profile, before it claims or
starts anything: the sidecar refuses `cron.run` with `cron_not_runnable` and the
Agent's message, with no reason, and the server answers `409`. The run's worker
asks again before it starts, so a profile marked in between runs nothing: a new
run fails with that message and a recovery stays unverified. An older Agent has
no such marker and runs the job as before.

## Advanced

The section opens automatically whenever a job already has one of these set.

### Script path

A script run on every tick. Relative paths resolve under `~/.hermes/scripts/`;
`.sh` and `.bash` run via bash, anything else via Python.

Its role depends on **Script-only**:

- **Off** (an agent job) — the script runs first and its stdout is injected into
  the prompt as context. Use it to collect data the prompt then reasons about.
- **On** (a script-only job) — the script *is* the job.

### Script-only job

Runs the script on schedule and delivers its stdout verbatim, with no LLM call.
Empty stdout delivers nothing, which is the classic watchdog pattern: the job
stays silent until something is wrong.

Constraints:

- A script-only job **requires** a script path.
- It **cannot** have a monitor source (see below).
- It **cannot** deliver to Hermes Inbox: a script-only run writes no session for the Inbox to file.
- Prompt, skills, and reasoning effort do not apply — there is no agent run to
  configure. The form keeps the values you entered, so turning Script-only back
  off restores them.

### Monitor source

A cheap change-detector that gates the agent: either an `http(s)://` URL fetched
each tick, or a script path (same resolution rules as **Script path**) run each
tick.

Each tick the source's output is compared to the previous tick's:

- **Identical** — the agent run is skipped entirely. No tokens are spent.
- **Changed** — the agent runs, with a diff of what changed injected into the
  prompt.
- **First tick** — always runs, to establish the baseline.

The output must be deterministic. A source that embeds a timestamp looks changed
on every tick and the monitor saves nothing.

A monitor cannot be combined with **Script-only**: the whole point of a monitor
is to wake or suppress an agent, and a script-only job has no agent to gate. The
server refuses the save rather than silently dropping one of the two — clear the
monitor first, or leave Script-only off.

### Continuity

Each run sees this job's own previous output, so it can skip what it already
reported and continue where it left off. Use it for scouts, monitors, and
incremental digests, where repeating yesterday's findings is the failure mode.

### Context from jobs

Injects the most recent output of the selected jobs as context on every run.
This chains jobs: job A collects, job B processes what A found.

Context jobs must belong to the execution profile's store. The editor requests
eligible choices from the server for the selected profile, including the
existing physical store when editing with no profile override. The server refuses
references to another store, including when jobs managed by the same creating
profile run under different execution profiles. Jobs shown read-only with
**Show all profiles** are not offered in the editor. Saved or draft references
that are no longer eligible remain removable, but cannot be selected again.

For a job's *own* previous output, use **Continuity** rather than selecting
itself.

### Reasoning effort

Pins this job to one reasoning level, overriding both the global setting and any
per-model override at run time. Levels above what the resolved model supports
are clamped or dropped by the provider, exactly as they are for the global
setting.

Leave it on Default unless the job specifically needs more or less deliberation
than the profile's default.

### Repeat count

How many times the job runs before it retires. Blank keeps the default: once for
a one-shot schedule, forever for a recurring one.

This is **set at creation only**. Once a job exists the scheduler tracks its
repeat state as a limit plus a completed count, so the form does not offer it on
edit — changing the limit of a running job is a `hermes cron` operation.
Duplicating a job does carry its limit over.

## Completion notifications

An unread completion marks its scheduled task and counts toward the
Notifications badge. Open the notice to jump to the named execution in
the task's Runs section. Use **Mark run read** on that execution to clear
its unread state. The action leaves other executions unread.

Runs lists the notification's execution separately from saved output files.
Hermes can reuse an output filename for two executions in the same second,
so a notice opens the execution in Runs without selecting an output file.
Turning off a task's **Completion toasts** keeps its inbox and unread marker.
Turning off **Notify on success** or **Notify on failure** suppresses inbox
notifications, unread markers, and toasts for those outcomes.

## Clearing a value

On edit, emptying a field clears it: an empty script path or monitor source
removes it, deselecting every chained job clears the chain, and unchecking
Continuity turns it off. Leaving a field untouched leaves it as it was.


## Start from a blueprint

When creating a task on Web or iOS, choose **Start from a blueprint** to browse
built-in automations and enabled plugins from the active profile. Plugin rows
show their plugin name. Fill the blueprint's slots and choose **Use blueprint**
to pre-fill the existing editor's name, prompt, schedule, delivery and skills.
Review or edit those fields before saving. Filling a blueprint creates no job.
Agents without the blueprint catalog keep the ordinary blank editor.

`GET /api/cron/blueprints` exposes the Agent's form schema and provenance;
`POST /api/cron/blueprints/fill` delegates validation and templating to the Agent.
Invalid slot values return HTTP 400. Blueprint membership is resolved in the
request's active profile on every sidecar call.
