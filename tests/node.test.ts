import type { IExecuteFunctions } from 'n8n-workflow';
import { NodeOperationError } from 'n8n-workflow';
import { describe, expect, it } from 'vitest';
import { SchemaBounceApi } from '../credentials/SchemaBounceApi.credentials';
import { SchemaBounce } from '../nodes/SchemaBounce/SchemaBounce.node';
import { searchAgents } from '../nodes/SchemaBounce/agentLocator';
import { CREDS, NODE, TOKEN } from './helpers';

interface Harness {
	context: IExecuteFunctions;
	requests: Array<Record<string, unknown>>;
}

function harness(opts: {
	params: Record<string, unknown>;
	responses: Array<{ statusCode: number; body: unknown } | Error>;
	continueOnFail?: boolean;
	credentials?: Record<string, unknown>;
	items?: number;
}): Harness {
	const requests: Array<Record<string, unknown>> = [];
	let index = 0;
	const context = {
		getInputData: () => Array.from({ length: opts.items ?? 1 }, () => ({ json: {} })),
		getCredentials: async () => opts.credentials ?? { ...CREDS },
		getNode: () => NODE,
		getWorkflow: () => ({ id: 'wf_9' }),
		getExecutionId: () => 'ex_7',
		continueOnFail: () => opts.continueOnFail ?? false,
		getNodeParameter: (name: string, _i: number, fallback?: unknown) =>
			name in opts.params ? opts.params[name] : fallback,
		helpers: {
			httpRequest: async (request: Record<string, unknown>) => {
				requests.push(request);
				const next = opts.responses[index++];
				if (next === undefined) throw new Error('unexpected request');
				if (next instanceof Error) throw next;
				return next;
			},
		},
	} as unknown as IExecuteFunctions;
	return { context, requests };
}

const tokenResponse = { statusCode: 200, body: { access_token: TOKEN } };
const completed = {
	statusCode: 200,
	body: {
		jsonrpc: '2.0',
		id: 1,
		result: {
			id: 'tsk_1',
			contextId: 'ctx_1',
			status: { state: 'TASK_STATE_COMPLETED' },
			artifacts: [{ name: 'response', index: 0, parts: [{ text: { text: 'Hello from the agent' } }] }],
		},
	},
};
const runParams = { resource: 'agent', operation: 'run', agentId: 'agent_1', message: 'Say hello', options: {} };

describe('SchemaBounce node description', () => {
	const description = new SchemaBounce().description;

	it('is usable as an AI tool and needs the credential', () => {
		expect(description.usableAsTool).toBe(true);
		expect(description.credentials).toEqual([{ name: 'schemaBounceApi', required: true }]);
	});

	it('exposes the agent picker search method', () => {
		expect(new SchemaBounce().methods.listSearch.searchAgents).toBe(searchAgents);
	});
});

describe('SchemaBounceApi credential', () => {
	const credential = new SchemaBounceApi();

	it('defaults the API URL and hides the secret', () => {
		const byName = Object.fromEntries(credential.properties.map((p) => [p.name, p]));
		expect(byName.apiUrl?.default).toBe('https://api.schemabounce.com');
		expect(byName.clientSecret?.typeOptions).toEqual({ password: true });
	});

	it('tests by exchanging a token with basic auth', () => {
		expect(credential.test.request).toMatchObject({
			url: '/api/v1/oauth/token',
			method: 'POST',
			body: 'grant_type=client_credentials',
			auth: { username: '={{$credentials.clientId}}', password: '={{$credentials.clientSecret}}' },
		});
	});
});

describe('SchemaBounce execute: run agent', () => {
	it('returns the reply and tags the run with the execution', async () => {
		const { context, requests } = harness({ params: runParams, responses: [tokenResponse, completed] });
		const [out] = await new SchemaBounce().execute.call(context);
		expect(out).toEqual([
			{
				json: { reply: 'Hello from the agent', state: 'TASK_STATE_COMPLETED', taskId: 'tsk_1', contextId: 'ctx_1' },
				pairedItem: { item: 0 },
			},
		]);
		const send = requests[1]?.body as { params: { metadata: unknown } };
		expect(send.params.metadata).toEqual({ externalRef: { source: 'a2a', externalId: 'n8n:workflow/wf_9/execution/ex_7' } });
		expect((requests[1]?.headers as Record<string, string>).Authorization).toBe(`Bearer ${TOKEN}`);
	});

	it('runs once per input item', async () => {
		const { context } = harness({ params: runParams, responses: [tokenResponse, completed, tokenResponse, completed], items: 2 });
		const [out] = await new SchemaBounce().execute.call(context);
		expect(out).toHaveLength(2);
		expect(out?.[1]?.pairedItem).toEqual({ item: 1 });
	});

	it('throws a node error when the token exchange fails, without the secret', async () => {
		const { context } = harness({ params: runParams, responses: [{ statusCode: 401, body: { error: 'invalid_client' } }] });
		const error = await new SchemaBounce().execute.call(context).catch((e: unknown) => e);
		expect(error).toBeInstanceOf(NodeOperationError);
		expect((error as Error).message).toContain('token exchange failed');
		expect(JSON.stringify(error, Object.getOwnPropertyNames(error))).not.toContain(CREDS.clientSecret);
	});

	it('returns an error item with the task id when the agent fails and continue on fail is on', async () => {
		const failed = {
			statusCode: 200,
			body: { jsonrpc: '2.0', id: 1, result: { id: 'tsk_1', contextId: 'ctx_1', status: { state: 'TASK_STATE_FAILED', message: 'out of budget' } } },
		};
		const { context } = harness({ params: runParams, responses: [tokenResponse, failed], continueOnFail: true });
		const [out] = await new SchemaBounce().execute.call(context);
		expect(out?.[0]?.json).toEqual({
			error: 'SchemaBounce agent task ended in TASK_STATE_FAILED: out of budget',
			state: 'TASK_STATE_FAILED',
			taskId: 'tsk_1',
			contextId: 'ctx_1',
		});
	});

	it('turns a transport failure into a plain message', async () => {
		const { context } = harness({ params: runParams, responses: [Object.assign(new Error('connect ECONNREFUSED'), { config: { auth: { password: CREDS.clientSecret } } })] });
		const error = (await new SchemaBounce().execute.call(context).catch((e: unknown) => e)) as Error;
		expect(error.message).toMatch(/refused the connection|Could not reach SchemaBounce/);
		expect(JSON.stringify(error, Object.getOwnPropertyNames(error))).not.toContain(CREDS.clientSecret);
	});

	it('rejects an empty message and an insecure API URL', async () => {
		const empty = harness({ params: { ...runParams, message: '  ' }, responses: [] });
		await expect(new SchemaBounce().execute.call(empty.context)).rejects.toThrow('Message is required');
		const insecure = harness({ params: runParams, responses: [], credentials: { ...CREDS, apiUrl: 'http://api.example.com' } });
		await expect(new SchemaBounce().execute.call(insecure.context)).rejects.toThrow(/HTTPS/);
	});
});

describe('SchemaBounce execute: get task', () => {
	it('reads a task by id', async () => {
		const { context, requests } = harness({
			params: { resource: 'task', operation: 'get', agentId: 'agent_1', taskId: 'tsk_1' },
			responses: [tokenResponse, completed],
		});
		const [out] = await new SchemaBounce().execute.call(context);
		expect(out?.[0]?.json).toMatchObject({ taskId: 'tsk_1', state: 'TASK_STATE_COMPLETED', reply: 'Hello from the agent' });
		expect((requests[1]?.body as { method: string }).method).toBe('tasks/get');
	});
});
