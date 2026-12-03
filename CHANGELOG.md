# Changelog

## 0.2.0

Data movement now leads (dec-370). Agent runs stay, listed after the pipeline items.

- **SchemaBounce Trigger**: starts a workflow on each row inserted, updated or
  deleted in a source that a pipeline route captures. Turning the workflow on
  creates a signed webhook destination and binds it to the route; turning it off
  removes both. Deliveries without a valid signature, or older than five
  minutes, are rejected. The n8n webhook URL must be public.
- **Record → Send**: sends the input items into a pipeline route whose source is
  an inbound webhook, in batches of up to 1000. Uses the service account token as a bearer, so
  the credential stays one set of fields. The service account needs the
  `pipeline:write` scope and a role that allows pipeline management; a 401 or
  403 names what is missing.
- **Pipeline Route → Pause, Resume**.
- Environment and route pickers read from the API.
- The `SchemaBounce` node is now version 2: new nodes default to the Record
  resource, and the Resource list shows Record and Pipeline Route before Agent
  and Task. Version 1 workflows keep the Agent resource and run unchanged.
- Package and node descriptions lead with data movement.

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
