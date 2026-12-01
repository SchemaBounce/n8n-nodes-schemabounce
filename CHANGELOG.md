# Changelog

## 0.1.0

First release.

- `SchemaBounce` node with two operations: **Agent → Run** and **Task → Get**.
- **Agent → Run** sends a message to a hosted agent, waits for the task to
  finish, and returns the reply, task ID, context ID, final state, and
  token and cost usage. It cancels the task when the timeout runs out.
- A Context ID option continues an earlier conversation.
- An agent picker lists the workspace's agents, with a By ID mode for service
  accounts that cannot list them.
- Runs are tagged with `externalRef` source `n8n` and the workflow and execution IDs. This needs a SchemaBounce API release that accepts the `n8n` source (next production promotion).
- Usable as a tool by the n8n AI Agent node.
- `SchemaBounce API` credential with a token-exchange test.
