# Pi Factorio

Pi Factorio adds tool permissions, questionnaires, checklists, subagents, and reusable workflows to the [Pi coding agent](https://pi.dev/). Use it to control what Pi can do, keep track of work, and delegate tasks without leaving your session.

MIT licensed · [Changelog](https://github.com/bejorock/pi-factorio/blob/main/CHANGELOG.md)

## Features

| Feature | What you can do |
| --- | --- |
| [Tool permissions](https://github.com/bejorock/pi-factorio/blob/main/src/features/permission/README.md) | Allow, ask, or deny tools using User and trusted Project rules. Approve individual requests in Pi or Moshi. |
| [Questionnaires](https://github.com/bejorock/pi-factorio/blob/main/src/features/ask/README.md) | Ask Pi to present up to four multiple-choice questions in a single form. |
| [Todo lists](https://github.com/bejorock/pi-factorio/blob/main/src/features/todos/README.md) | Track tasks in the current session and browse them with `/todos`. |
| [Hub pairing](https://github.com/bejorock/pi-factorio/blob/main/src/features/hub/README.md) | Mirror your branch's checklist, search the Hub Wiki, and publish a reviewed session draft. |
| [Subagents](https://github.com/bejorock/pi-factorio/blob/main/src/features/subagents/README.md) | Delegate to a project-defined agent with `/subagents` or from chat. View past runs with `/subagent-runs`. |
| [Workflows](https://github.com/bejorock/pi-factorio/blob/main/src/features/workflow/README.md) | Combine tools and agents in reusable JavaScript scripts. Launch them with `/workflows` and inspect runs with `/workflow-runs`. |

Use `/factorio-config` to change Factorio settings.

## Installation

You need [Pi](https://docs.pi.dev/latest/quickstart) and Node.js 22.19 or newer. In your shell, run:

```sh
pi install npm:pi-factorio
```

Run `pi` from your project's directory, or type `/reload` if Pi is already open. In Pi, run `/factorio-status` to confirm Factorio loaded. For the examples below, select a model in Pi (use `/login` if you haven't set one up yet).

Upgrading to 0.7.0? See the [migration guide](https://github.com/bejorock/pi-factorio/blob/main/CHANGELOG.md#breaking-changes-and-migration) for changes to scripts, profiles, and tool names.

If you already use [RPIV Todo](https://github.com/bejorock/pi-factorio/blob/main/src/features/todos/README.md#switch-from-rpiv-todo), disable it first: both extensions provide `/todos`. If you use `pi-tasks`, disable it too: both extensions register `task_update`.

## Choose how Pi works

Run `/factorio-mode default` or `/factorio-mode ultracode`, or open `/factorio-config` → **Agent** → **Mode**. Run `/factorio-mode` by itself to see the current mode.

| Mode | How Pi works |
| --- | --- |
| **Default** | Pi's normal prompt with Factorio's tool tips and skills. Pi decides when to use tools, workflows, or subagents. |
| **UltraCode** | Carry approved work through to a verified result. Take routine dev steps without asking again, use workflows and subagents when they help, and apply SOLID and reuse without overengineering. Pause for your decisions on architecture, specs, libraries, business processes, or scope. A colored **⚡ UltraCode** badge appears in the terminal footer. |

The setting is per Pi profile and applies from the next turn. Custom or forced Pi prompts are left alone. Neither mode changes approvals, tool access, or thinking effort. Document designated dev services and targets in your project instructions so Pi knows which ones are in scope.

## Examples

### Require approval for a tool

Tool permissions are off by default. Go to `/factorio-config` → **Permissions** → **Tool permissions**, choose **On**, and run `/reload`. Unmatched actions default to **Ask**. To customize the rules, open `/factorio-permissions` and choose **User** or **Project**; for example, set `read` to **Allow** and leave `write` on **Ask**. Matching rules in a trusted Project take precedence over User rules. See the [permission guide](https://github.com/bejorock/pi-factorio/blob/main/src/features/permission/README.md) for rule patterns, advanced prompts, and what the policy covers.

### Ask a question or track a checklist

Type either of these prompts in Pi:

> Use `questionnaire` to ask me whether to run a quick check or the full test suite. Don't run anything yet.

> Make a Todo checklist for reviewing this change, running the tests, and updating the docs.

Pick an answer in the question form. To browse the checklist, type `/todos`.

To share the checklist and use the `notes` tool, run `/factorio-hub connect`. Enter the Hub address and paste the dedicated agent token into the masked prompt. The first successful Todo or session Wiki write creates the work session. `/factorio-hub status` gives you the agent's board and Wiki links. Without pairing, Todos stay local and `notes` is unavailable.

### Delegate to a subagent

In a trusted project with a model selected in Pi, save this as `.pi/extensions/pi-factorio/agents/reader.md`:

```markdown
---
name: reader
description: Summarize a project file
tools: [read]
extensions: []
defaultContext: fresh
---
Read the file named in the task and summarize it in three bullets. Do not modify files.
```

Type `/subagents`, pick `reader`, and enter `Summarize README.md` (or name another file). From chat, Pi uses `subagent({ tasks: [{ agent: "reader", task: "Summarize README.md" }] })`. Add entries to the same list for independent jobs.

### Run a workflow

In the same project, save this as `.pi/extensions/pi-factorio/workflows/read-preview.js`:

```js
export const meta = {
  name: "read-preview",
  description: "Show the first 200 characters of a file",
  isolated: true,
  tools: ["read"],
};

const result = await tools.read({ path: args?.path ?? "README.md" });
return result.content[0]?.text.slice(0, 200);
```

Type `/workflows`, select `read-preview`, and leave the arguments blank or enter `{"path":"some-other-file.md"}`. Only run scripts you trust.

### Use Moshi or Herdr (optional)

- **Moshi:** Install the [Moshi Pi hook](https://getmoshi.app/docs/chat-view-pi) and restart Pi in a Moshi-connected terminal to answer questionnaires and respond to native tool approvals from your phone. For checklists in saved sessions, go to `/factorio-config` → **Todo integrations → Moshi checklists → On**, then `/reload`.
- **Herdr:** With the [Herdr Pi integration](https://herdr.dev/tui/docs/integrations/) installed, Factorio adds activity details to Pi's existing status row automatically.
