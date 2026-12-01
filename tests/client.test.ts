import { describe, expect, it } from 'vitest';
import { codeOf, statusOf } from '../nodes/SchemaBounce/transport/errors';
import {
	exchangeToken,
	isContextBusy,
	listAgents,
	parseCredentials,
	rpc,
	sendMessage,
} from '../nodes/SchemaBounce/transport/client';
import { CREDS, NODE, TOKEN, rpcErr, rpcOk, scriptedHttp, tokenOk } from './helpers';

describe('parseCredentials', () => {
	const base = { apiUrl: 'https://api.schemabounce.com/', workspaceId: ' ws_1 ', clientId: 'c', clientSecret: 's' };

	it('trims values and strips a trailing slash', () => {
		expect(parseCredentials(NODE, base)).toEqual({
			apiUrl: 'https://api.schemabounce.com',
			workspaceId: 'ws_1',
			clientId: 'c',
			clientSecret: 's',
		});
	});

	it('accepts loopback http only', () => {
		expect(parseCredentials(NODE, { ...base, apiUrl: 'http://localhost:30080' }).apiUrl).toBe('http://localhost:30080');
		expect(parseCredentials(NODE, { ...base, apiUrl: 'http://127.0.0.1:8080' }).apiUrl).toBe('http://127.0.0.1:8080');
		expect(() => parseCredentials(NODE, { ...base, apiUrl: 'http://api.example.com' })).toThrow(/HTTPS/);
	});

	it('rejects missing fields without echoing the secret', () => {
		expect(() => parseCredentials(NODE, { ...base, clientSecret: '' })).toThrow('Client Secret is required');
		expect(() => parseCredentials(NODE, { ...base, apiUrl: 'not a url' })).toThrow(/valid URL/);
	});
});

describe('exchangeToken', () => {
	it('posts client_credentials with basic auth and returns the token', async () => {
		const { http, calls } = scriptedHttp([tokenOk]);
		await expect(exchangeToken({ http: http, node: NODE }, CREDS)).resolves.toBe(TOKEN);
		expect(calls[0]).toMatchObject({
			method: 'POST',
			url: 'https://api.example.test/api/v1/oauth/token',
			body: 'grant_type=client_credentials',
			auth: { username: CREDS.clientId, password: CREDS.clientSecret },
		});
	});

	it('reports a rejected credential and never leaks the secret', async () => {
		const { http } = scriptedHttp([{ statusCode: 401, body: { error: 'invalid_client', error_description: 'bad client' } }]);
		const error = await exchangeToken({ http: http, node: NODE }, CREDS).catch((e: unknown) => e);
		expect((error as Error).message).toBe('SchemaBounce token exchange failed: bad client');
		expect(codeOf(error)).toBe('token_exchange_failed');
		expect(JSON.stringify(error, Object.getOwnPropertyNames(error))).not.toContain(CREDS.clientSecret);
		expect((error as Error).message).not.toContain(CREDS.clientSecret);
	});

	it('falls back to the status when the body is not JSON', async () => {
		const { http } = scriptedHttp([{ statusCode: 502, body: '<html>bad gateway</html>' }]);
		await expect(exchangeToken({ http: http, node: NODE }, CREDS)).rejects.toThrow('token exchange failed with HTTP 502');
	});

	it('fails when the response has no access token', async () => {
		const { http } = scriptedHttp([{ statusCode: 200, body: '{}' }]);
		await expect(exchangeToken({ http: http, node: NODE }, CREDS)).rejects.toSatisfy((e: unknown) => codeOf(e) === 'token_missing');
	});
});

describe('rpc and sendMessage', () => {
	it('sends the A2A request shape with the bearer token and externalRef', async () => {
		const { http, calls } = scriptedHttp([rpcOk({ id: 'tsk_1', contextId: 'ctx_1', status: { state: 'TASK_STATE_SUBMITTED' } })]);
		await sendMessage({ http: http, node: NODE }, CREDS, TOKEN, 'agent one', { text: 'hello', contextId: 'ctx_9', externalId: 'n8n:workflow/1/execution/2' });
		expect(calls[0]?.url).toBe('https://api.example.test/api/v1/a2a/ws_test/agent%20one');
		expect(calls[0]?.headers?.Authorization).toBe(`Bearer ${TOKEN}`);
		expect(calls[0]?.body).toEqual({
			jsonrpc: '2.0',
			id: 1,
			method: 'message/send',
			params: {
				message: { role: 'user', parts: [{ text: { text: 'hello' } }], contextId: 'ctx_9' },
				metadata: { externalRef: { source: 'a2a', externalId: 'n8n:workflow/1/execution/2' } },
			},
		});
	});

	it('omits contextId when none is given', async () => {
		const { http, calls } = scriptedHttp([rpcOk({ id: 't', contextId: 'c', status: { state: 'TASK_STATE_SUBMITTED' } })]);
		await sendMessage({ http: http, node: NODE }, CREDS, TOKEN, 'a', { text: 'x', externalId: 'e' });
		const params = (calls[0]?.body as { params: { message: Record<string, unknown> } }).params;
		expect(params.message).not.toHaveProperty('contextId');
	});

	it('surfaces a JSON-RPC error carried on a non-2xx status', async () => {
		const { http } = scriptedHttp([rpcErr(-32010, 'context busy', 409)]);
		const error = await rpc({ http: http, node: NODE }, CREDS, TOKEN, 'a', 'message/send', {}).catch((e: unknown) => e);
		expect(isContextBusy(error)).toBe(true);
		expect(statusOf(error)).toBe(409);
		expect((error as Error).message).toBe('context busy');
	});

	it('reports a plain HTTP failure and a missing result', async () => {
		const first = scriptedHttp([{ statusCode: 500, body: { message: 'boom' } }]);
		await expect(rpc({ http: first.http, node: NODE }, CREDS, TOKEN, 'a', 'tasks/get', {})).rejects.toThrow('tasks/get failed: boom');
		const second = scriptedHttp([{ statusCode: 200, body: { jsonrpc: '2.0', id: 1 } }]);
		await expect(rpc({ http: second.http, node: NODE }, CREDS, TOKEN, 'a', 'tasks/get', {})).rejects.toSatisfy((e: unknown) => codeOf(e) === 'a2a_result_missing');
	});
});

describe('listAgents', () => {
	it('reads the enveloped roster', async () => {
		const { http, calls } = scriptedHttp([
			{ statusCode: 200, body: { success: true, data: { agents: [{ agentId: 'b', name: 'Beta' }, { agentId: 'a' }, { name: 'no id' }] } } },
		]);
		await expect(listAgents({ http: http, node: NODE }, CREDS, TOKEN)).resolves.toEqual([
			{ agentId: 'b', name: 'Beta' },
			{ agentId: 'a', name: 'a' },
		]);
		expect(calls[0]?.url).toBe('https://api.example.test/api/v1/workspaces/ws_test/agent-data-layer/data/agents?view=slim');
	});

	it('fails with the status when the service account cannot list agents', async () => {
		const { http } = scriptedHttp([{ statusCode: 403, body: {} }]);
		await expect(listAgents({ http: http, node: NODE }, CREDS, TOKEN)).rejects.toThrow('HTTP 403');
	});
});
