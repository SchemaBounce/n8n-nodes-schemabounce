# n8n-nodes-schemabounce

An [n8n](https://n8n.io) community node that runs a hosted [SchemaBounce](https://schemabounce.com) agent. Send an agent a message, wait for it to finish, and use its reply in the rest of your workflow. The node also works as a tool for n8n's AI Agent node.

Setup from the SchemaBounce side: [Connect an Orchestrator](https://schemabounce.com/docs/integrations/connect-orchestrator). Product docs: [schemabounce.com/docs](https://schemabounce.com/docs).

- [Installation](#installation)
- [Credentials](#credentials)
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

The node signs in with a SchemaBounce workspace service account.

1. In SchemaBounce, open **Agents → Orchestrators**, choose the agent this workflow will use, and select **Create adapter config**. This creates a service account limited to that one agent. You can also create one in **Workspace Settings → Service Accounts**. Give it access to the agent and nothing else.
2. Copy the client ID and client secret. The secret is shown once.
3. In n8n, add a **SchemaBounce API** credential:

| Field | Value |
| --- | --- |
| API URL | `https://api.schemabounce.com`. HTTPS is required. `http://localhost` and `http://127.0.0.1` are accepted for local development. |
| Workspace ID | The workspace ID, for example `ws_abc123`. |
| Client ID | The service account client ID. |
| Client Secret | The service account client secret. |

**Test** on the credential exchanges the client ID and secret for a token. A green result means the credential is valid. It does not check access to a particular agent.

## Operations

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
      "typeVersion": 1,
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
