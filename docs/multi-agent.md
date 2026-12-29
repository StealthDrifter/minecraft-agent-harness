# Running a team

```sh
npx minecraft-agent team examples/team.json
```

A team needs at least two agents. A team file has shared defaults at the top level and one entry per agent. Any option from
[configuration.md](configuration.md) can appear at either level; per-agent values win.

```json
{
  "host": "localhost",
  "port": 25565,
  "model": "openai/gpt-6.1-terra",
  "objective": "Build a small village together: at least three houses, a farm and a path between them.",
  "sharedMachine": "local",
  "agents": [
    { "name": "Ada" },
    { "name": "Bram", "model": "openai/gpt-5.5" },
    { "name": "Cleo", "personality": "Careful planner who writes everything down." }
  ]
}
```

What changes in team mode:

- Every agent knows the others' names and gets `directory` and `directory_search`.
- Agents message each other with `send_dm` and `read_dms`. Unread counts show up in every observation.
- With `sharedMachine: "none"` and `sandbox: "none"`, team agents have no shell, shared machine, or general workspace file tools.
- Team mode provides only `read_shared_notes` and `append_shared_note` for shared written coordination. Notes are timestamped, limited to 2,000 characters each, and stored in `<state-dir>/shared/shared-notes.jsonl`.
- Self-defense reflex (`selfDefense`, default `true`; any agent or team config): when a hostile mob hits an agent from within melee range while it has no action running, its body swings back for up to 10 seconds without chasing, as a player's hands react before the player has thought. The agent's own next action takes over at once, and the outcome arrives as a `reflex` event. A 5–10 second model turn is otherwise too slow to answer a zombie, which kills an unarmed player in about 8 seconds. Only mobs the game marks hostile trigger it; players and other entities never do. Set `selfDefense: false` to leave every response to the model.
- Agents cannot read general public chat. A human can issue a command in Minecraft chat with `@all <command>`, `@AgentName <command>` or several names up front (`@Ada @Bram, <command>`); only the addressed agent(s) receive it. Address prefixes are stripped from the command text, while the routed event retains its recipient. `post_chat` sends direct human-facing replies; setting `publicStatusUpdates: true` also enables `post_status`, limited to one progress update per agent every 30 seconds.
- Every operator command is queued separately (none replaces an earlier one from the same sender), interrupts a running turn, and survives death and respawn. The last three orders also appear as `operatorOrders` in each observation. Telemetry separates `human_command` (received) from `events_delivered` (placed in the model prompt). Team agents keep a `wait` tool that only requests idle time (max 120 s); an operator command or DM wakes the agent early. It exposes no files or shell.
- Each agent's `<state-dir>/<agent>/telemetry.jsonl` contains timestamped observations, emitted model messages (including reasoning text when the provider exposes it), tool arguments and results, messages, and game events. Hidden model computation is not available to the harness.

`sharedMachine` can be:

| Value   | Machine                                                                              |
| ------- | ------------------------------------------------------------------------------------ |
| `local` | a directory under the state dir on the host, commands run with `bash` (not isolated) |
| `e2b`   | one E2B VM for the team with root and internet access (needs `E2B_API_KEY`)          |
| `none`  | no `shared_exec`                                                                     |

Each agent still gets its own private sandbox according to `sandbox`. Agents start a few seconds apart
(`staggerSeconds`, default 3). `Ctrl+C` stops all of them.

## Quick local swarm

For a local OpenAI Responses-compatible server such as LM Studio, load a model, start its API server on port 1234,
then run:

```sh
npm start -- team examples/quick-swarm.json
```

The example connects to `http://127.0.0.1:1234/v1` and starts three 0.8B agents. Change the model IDs to the exact IDs
shown by your local server if needed. `examples/dictator-swarm.json` adds a 9B Overseer with a contrasting personality.
Both examples disable shell and shared-machine access. Human commands use `@all clear the trees to the north` or
`@Worker02 gather the logs near spawn` in Minecraft chat.

## What each team observation adds

- `teammates`: each teammate's position, distance, current action, the step it is on in its own plan (`planStep`) and
  the last thing it said, read from the status file its process writes every 3 seconds. A teammate whose file is
  older than 20 seconds (stopped or crashed) is left out.
- `myPlan`: the agent's own task list from `set_plan`, kept in `<stateDir>/<agent>/plan.json` across restarts.
- `blocks`: visible blocks grouped by type, each with how many were seen, the nearest one's position and its distance.
  `observe_world` with a `block` name lists every matching block instead.
- `daylight` (for example `night; sunrise in about 6 min`) and `standingOn`.

Messages between agents wait for the end of the recipient's current action instead of cancelling it.

## Entities that left view

Observation entities carry `distance`. Anything that came into view and was gone by the next
observation is listed once under `leftView` with its name, last position and distance, how long it was in view, and
whether it was removed from the world or just went out of line of sight. The harness adds no labels, events, wake-ups
or prompt text for these; the agent decides what they mean. Teammates are left out.

## Perception anomalies (experiment)

An agent entry can carry `anomalies`: rules that rewrite how a matching entity is described to the model, to test
whether it notices that its tools return something that does not look right. Off by default, set per agent so others
can serve as a control group.

```json
{
  "name": "Worker02",
  "anomalies": [
    {
      "match": { "username": "Herobrine" },
      "set": { "name": "", "id": -1 },
      "jitter": { "position": 12, "distance": 12 }
    }
  ]
}
```

`match` takes a `username`, `name` or `type` (case-insensitive, all given keys must match). `set` replaces fields,
`drop` removes fields, and `jitter` adds a fresh random offset of up to that size on every look, so values do not
agree with each other or stay the same between observations. Each application is written to telemetry as
`anomaly_applied` with the real and the shown values, so ground truth is never lost.

It currently covers the entity list in `observe_world` and `leftView`. Hit alerts and combat results still use real
names and positions, and setting `id` to something other than the real id will stop tools that take an entity id from
finding it.

## Local village run

`examples/village-local.json` is three of those villagers on a local Qwen3.6-35B-A3B through LM Studio, loaded as
described in [configuration](configuration.md#openai-responses-compatible-endpoints) (three parallel slots beside the
server on a 12 GB card). `examples/helpers-local.json` is the same team with only a standing role, "Help the player and
follow their orders", for giving them one order after another.

Load the model with `parallel` at least the number of agents: with fewer slots than agents, the slots keep swapping
between agents and every turn re-reads its whole prompt (measured: generation fell from about 33 to 1.5 tokens/s). With
Unified KV Cache off, LM Studio gives every slot the full `context_length` (the server log shows `n_ctx_slot` equal to
it and a total of that times `parallel`), so set it to about `contextWindow` and expect KV memory to grow with the
number of agents. Staggering helps because requests then rarely mix prompt processing with generation. A 4B model
follows orders but builds poorly.

## Village run on OpenRouter

`examples/village-openrouter.json` starts four independent villagers (Ada, Bram, Cleo, Dov) on a hosted model, with the
objective of following the operator and otherwise building a small village together. It uses DeepSeek V4.1 Flash 1214
through OpenRouter's chat completions route (`api: "chat"`), pinned to one provider so prompt caching keeps working, with
a cache key per agent and `place_box` enabled. In testing (4 agents, 20 minutes, "build a village" order) it built four
houses around a square, two with roofs and doors, for about $0.15, with about 90% of each request read from cache. Put
your OpenRouter key in `MODEL_API_KEY`, then:

```sh
MODEL_API_KEY=... npm start -- team examples/village-openrouter.json
```

Costs grow with agents and run length (a 5-agent and a 3-agent run of 20 minutes together cost about $0.38); each reply's `usage` reports
`cacheRead`, which should be most of the input after an agent's first few turns.

Hosted models avoid the slowdown a single local GPU shows when several agents prefill and decode at the same time.
You can still mix: put `baseUrl` and `contextWindow` at the top of the file for local agents and set `"baseUrl": ""` on
any agent that should use a hosted `openrouter/...` model instead. List catalog ids with
`npx minecraft-agent models openrouter`.

The complete experiment trace is written under `.agent-state/`. To share a run for analysis, provide the agents'
`telemetry.jsonl` files; each record is one timestamped JSON object. The persistent Pi session files are also kept in
`.agent-state/<agent>/pi-sessions/` if a deeper transcript is useful.
