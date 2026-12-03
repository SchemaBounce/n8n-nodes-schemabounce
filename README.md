# n8n-nodes-schemabounce

[n8n](https://n8n.io) community nodes for [SchemaBounce](https://schemabounce.com), a data movement platform. Start a workflow when a pipeline captures a database change, send records into a SchemaBounce pipeline, and pause or resume a pipeline route. The same node also runs a hosted SchemaBounce agent and works as a tool for n8n's AI Agent node.

Setup from the SchemaBounce side: [Connect an Orchestrator](https://schemabounce.com/docs/integrations/connect-orchestrator). Product docs: [schemabounce.com/docs](https://schemabounce.com/docs).

| Node | What it does |
| --- | --- |
| **SchemaBounce Trigger** | Starts a workflow on each row inserted, updated or deleted in a source that a pipeline route captures. |
| **SchemaBounce** → Record → Send | Sends the input items into a pipeline route whose source is an inbound webhook. |
| **SchemaBounce** → Pipeline Route → Pause, Resume | Stops or restarts a route. |
| **SchemaBounce** → Agent → Run, Task → Get | Sends a message to a hosted agent and returns its reply. |

- [Installation](#installation)
- [Credentials](#credentials)
- [SchemaBounce Trigger](#schemabounce-trigger)
- [Operations](#operations)
- [Example workflow](#example-workflow)
- [Use it as an AI Agent tool](#use-it-as-an-ai-agent-tool)
- [Behavior to know about](#behavior-to-know-about)
- [Compatibility](#compatibility)

## Installation

Follow n8n's [community node installation guide](https://docs.n8n.io/integrations/community-nodes/installation/) and enter the package name:

```
@schemabounce/n8n-nodes-schemabounce
```

## Credentials

The nodes sign in with a SchemaBounce workspace service account.

1. In SchemaBounce, open **Workspace Settings → Service Accounts** and create an account. Give it only what the nodes you use need:

| You use | Scopes the service account needs |
| --- | --- |
| Trigger | `environments:read`, `pipeline:read`, `pipeline:write`, `sinks:read`, `sinks:write` |
| Record → Send | none from the service account (see the ingest key below) |
| Pipeline Route → Pause, Resume | `environments:read`, `pipeline:read`, `pipeline:write` |
| Agent, Task | access to the agent. **Agents → Orchestrators → Create adapter config** creates an account limited to one agent. |

2. Copy the client ID and client secret. The secret is shown once.
3. In n8n, add a **SchemaBounce API** credential:

| Field | Value |
| --- | --- |
| API URL | `https://api.schemabounce.com`. HTTPS is required. `http://localhost` and `http://127.0.0.1` are accepted for local development. |
| Workspace ID | The workspace ID, for example `ws_abc123`. |
| Client ID | The service account client ID. |
| Client Secret | The service account client secret. |
| Ingest Key | Optional. Only for **Record → Send**. See below. |

**Test** on the credential exchanges the client ID and secret for a token. A green result means the credential is valid. It does not check access to a particular route or agent.

### Ingest key (Record → Send only)

SchemaBounce's ingest endpoint does not accept the service account token. It accepts a pipeline ingest key in the `X-API-Key` header. Create one in the SchemaBounce console (pipeline keys), or with a service account that has `pipeline:write`:

```
POST /api/v1/workspaces/{workspaceId}/pipeline/keys
{ "name": "n8n", "environment_id": "env_..." }
```

The secret in the response is shown once. Paste it into **Ingest Key**. The node sends it only to the ingest endpoint and never logs it.

## SchemaBounce Trigger

Starts the workflow for each change a pipeline route captures. Pick the **Environment** and the **Route** (both come from your workspace), and which **Changes** to listen for: insert, update, delete.

How it works. Turning the workflow on creates a webhook destination in the route's environment, pointed at the workflow's n8n webhook URL, and binds it to the route. Turning the workflow off removes both. SchemaBounce signs every delivery (`X-SchemaBounce-Signature`, an HMAC of the timestamp and body), and the node rejects any request without a valid signature or older than five minutes, so the public webhook URL cannot be used to start the workflow by hand. The signing secret is kept in the workflow's static data.

Each delivery is one item with the event as SchemaBounce sends it:

```json
{
  "id": "98213238-ca4c-489d-99fc-ad80f3ed1e21",
  "source_type": "webhook",
  "source_name": "webhook_batch",
  "event_type": "insert",
  "operation": "INSERT",
  "payload": { "order_id": 3, "total": 7 },
  "produced_at": "2026-12-03T18:38:05.471514723Z",
  "timestamp": "2026-12-03T18:38:05.480540136Z",
  "route_id": "79a6fab9-bfa0-4951-8322-e10d7abda0c7",
  "workspace_id": "ws_h0gkvnch",
  "environment_id": "env_2j6c1oqp",
  "metadata": { "enqueued_at": "2026-12-03T18:38:05.480540136Z", "lsn": "" }
}
```

For a database source the event also carries the table and schema, and `payload` is the changed row. The sample above came from a webhook-source route, which uses the same delivery path.

Two limits to plan for:

- **The n8n webhook URL must be public.** SchemaBounce refuses to deliver to private addresses, so a self-hosted n8n on a private network cannot receive deliveries. Set `WEBHOOK_URL` on n8n to its public address.
- **Each turn on or off takes about 40 seconds to apply.** Adding or removing the destination re-renders the environment's worker. The first delivery arrives after that.

Pausing the route in SchemaBounce stops deliveries without removing the destination.

## Operations

### Record → Send

Sends every input item to a pipeline route whose source is an inbound webhook, as one batch (up to 1000 items per request, split automatically). It runs once for the whole input and returns one item.

| Parameter | Description |
| --- | --- |
| Route | A webhook-source route. The list shows webhook routes in every environment. |

Needs the **Ingest Key** on the credential. Output:

```json
{ "accepted": 3, "eventIds": ["47612537-0e35-4e63-988a-635e77f0c94e", "..."], "routeId": "79a6fab9-bfa0-4951-8322-e10d7abda0c7" }
```

### Pipeline Route → Pause, Resume

Pauses or resumes a route. Pick the **Environment**, then the **Route**. Output: `{ "routeId", "status", "environmentId" }` where `status` is `paused` or `active`.

### Agent → Run

Sends a message to a hosted agent and waits for the task to reach a final state.

| Parameter | Description |
| --- | --- |
| Agent | The agent to run. Pick from the list, or choose **By ID** and type the agent ID. A service account limited to one agent cannot list agents, so use **By ID** for it. |
| Message | The text to send. |
| Context ID (option) | Continue an earlier conversation. Paste the `contextId` from a previous run. Empty starts a new conversation. |
| Timeout (option) | Seconds to wait for the agent. Default 300. When it runs out, the node asks SchemaBounce to cancel the task and fails. |

Output, one item per input item:

```json
{
  "reply": "Q1 pipeline: 142 deals worth $2.3M.",
  "state": "TASK_STATE_COMPLETED",
  "taskId": "tsk_a1b2c3d4e5f6",
  "contextId": "ctx_x7y8z9",
  "usage": {
    "inputTokens": 1200,
    "outputTokens": 340,
    "provider": "anthropic",
    "model": "claude-haiku-4-5",
    "costUsd": 0.0042,
    "costStatus": "reported"
  }
}
```

`usage` appears when SchemaBounce has recorded usage for the run. `costStatus` is `reported` for a reconciled cost, `estimated` for an estimate, and `unpriced` when no cost is available (the `costUsd` field is then absent).

If the agent's task ends as failed, canceled, or rejected, the node fails with the agent's message and the task ID. With **Continue On Fail** on, the item carries `error`, `state`, `taskId`, and `contextId` instead.

### Task → Get

Reads a task by ID: its current state, reply so far, and usage. It never fails because of the task's state. Use it to check a task that a run timed out on, or one started elsewhere. It needs the agent that owns the task.

## Example workflow

A webhook asks a SchemaBounce agent a question and responds with the answer. Import this JSON through **Import from URL or file** in the n8n editor, then pick your credential and agent.

```json
{
  "name": "Ask a SchemaBounce agent",
  "nodes": [
    {
      "parameters": { "httpMethod": "POST", "path": "ask-agent", "responseMode": "lastNode" },
      "name": "Webhook",
      "type": "n8n-nodes-base.webhook",
      "typeVersion": 2,
      "position": [0, 0]
    },
    {
      "parameters": {
        "resource": "agent",
        "operation": "run",
        "agentId": { "__rl": true, "mode": "id", "value": "your-agent-id" },
        "message": "={{ $json.body.question }}",
        "options": { "timeoutSec": 120 }
      },
      "name": "SchemaBounce",
      "type": "@schemabounce/n8n-nodes-schemabounce.schemaBounce",
      "typeVersion": 2,
      "position": [240, 0],
      "credentials": { "schemaBounceApi": { "id": "", "name": "SchemaBounce API" } }
    }
  ],
  "connections": {
    "Webhook": { "main": [[{ "node": "SchemaBounce", "type": "main", "index": 0 }]] }
  }
}
```

To keep a conversation going, put `{{ $json.contextId }}` from the first run into the **Context ID** option of the next one.

## Use it as an AI Agent tool

The node is marked usable as a tool. Add it to an **AI Agent** node's tools, set the agent, and let the model fill in **Message** (use `{{ $fromAI('message') }}`). The AI Agent can then hand work to a SchemaBounce agent and read its reply.

## Behavior to know about

- **One turn per conversation.** SchemaBounce runs one turn at a time per Context ID. Sending while the previous turn still runs fails with "context busy". Wait for it and retry.
- **Conversations belong to the service account.** A Context ID only continues for the same service account and agent that created it. After you rotate the secret or switch accounts, the next run starts a new conversation.
- **Waiting states.** A task that waits on a person's approval in SchemaBounce is not finished, so the node keeps waiting until the timeout. Approve it in the SchemaBounce Inbox, or raise the timeout.
- **Cost.** Runs bill to your SchemaBounce workspace under its own budgets and approvals. The node only reports the cost.
- **Run tagging.** Each run is tagged in SchemaBounce with the n8n workflow and execution ID (`externalRef` source `n8n`), so you can trace it back. This needs a SchemaBounce API release that accepts the `n8n` source. It ships with the next production promotion. Until then a run sent to an older API fails with HTTP 400.
- **No secrets in output.** The node never writes the client secret or the access token to its output, errors, or logs.

## Compatibility

Built against n8n nodes API version 1 and `n8n-workflow` 2.x. The node uses only n8n's own request helper and has no runtime dependencies.

## Development

```sh
npm install
npm run lint
npm run typecheck
npm test
npm run build
```

## Releasing

All work lands on `development`. `main` is the release branch: it only changes through a pull request from `development`, and every npm publish runs from `main`.

1. On `development`, bump `version` in `package.json` and add the `CHANGELOG.md` entry.
2. Open a pull request from `development` to `main` and merge it.
3. From `main`, run the **Publish to npm** workflow from the Actions tab. It defaults to a dry run that type-checks, lints, builds, tests and packs without publishing.
4. Run it again with the dry run box cleared to publish. The workflow refuses any ref other than `main` and any version already on npm.

The workflow uses npm trusted publishing: GitHub proves the workflow's identity to npm over OIDC, so there is no token and no repository secret, and npm attaches a provenance attestation.

### One-time setup

npm cannot register a trusted publisher for a package that does not exist yet, so a maintainer publishes the first version by hand from `main` (`npm publish --access public`). Then:

1. On npmjs.com, under the package's Settings, add a trusted publisher: GitHub Actions, organization `SchemaBounce`, repository `n8n-nodes-schemabounce`, workflow filename `publish.yml`, environment `npm-publish`.
2. Set publishing access to "Require two-factor authentication and disallow tokens".

The `npm-publish` environment on GitHub requires a reviewer's approval and deploys only from protected branches, so a publish needs a second person and cannot run from `development`.

See [CHANGELOG.md](CHANGELOG.md) for versions.

## Resources

- [SchemaBounce docs](https://schemabounce.com/docs)
- [Connect an Orchestrator](https://schemabounce.com/docs/integrations/connect-orchestrator)
- [n8n community nodes docs](https://docs.n8n.io/integrations/#community-nodes)

## License

[MIT](LICENSE)
