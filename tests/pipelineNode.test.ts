import { createHmac } from 'node:crypto';
import type {
	IExecuteFunctions,
	IHookFunctions,
	ILoadOptionsFunctions,
	IWebhookFunctions,
} from 'n8n-workflow';
import { describe, expect, it } from 'vitest';
import { SchemaBounceApi } from '../credentials/SchemaBounceApi.credentials';
import { SchemaBounce } from '../nodes/SchemaBounce/SchemaBounce.node';
import { SchemaBounceTrigger } from '../nodes/SchemaBounce/SchemaBounceTrigger.node';
import { CREDS, NODE, TOKEN } from './helpers';

type Reply = { statusCode: number; body: unknown } | Error;
const tokenResponse = { statusCode: 200, body: { access_token: TOKEN } };

function http(responses: Reply[]) {
	const requests: Array<Record<string, unknown>> = [];
	let index = 0;
	return {
		requests,
		httpRequest: async (request: Record<string, unknown>) => {
			requests.push(request);
			const next = responses[index++];
			if (next === undefined) throw new Error('unexpected request');
			if (next instanceof Error) throw next;
			return next;
		},
	};
}

function executeContext(opts: {
	params: Record<string, unknown>;
	responses: Reply[];
	items?: Array<Record<string, unknown>>;
	credentials?: Record<string, unknown>;
}) {
	const h = http(opts.responses);
	const context = {
		getInputData: () => (opts.items ?? [{}]).map((json) => ({ json })),
		getCredentials: async () => opts.credentials ?? { ...CREDS },
		getNode: () => NODE,
		getWorkflow: () => ({ id: 'wf_9' }),
		getExecutionId: () => 'ex_7',
		continueOnFail: () => false,
		getNodeParameter: (name: string, _i: number, fallback?: unknown) =>
			name in opts.params ? opts.params[name] : fallback,
		helpers: { httpRequest: h.httpRequest },
	} as unknown as IExecuteFunctions;
	return { context, requests: h.requests };
}

describe('SchemaBounce node description: ETL first (dec-370)', () => {
	const description = new SchemaBounce().description;
	const resource = (version: number) =>
		description.properties.find(
			(p) => p.name === 'resource' && JSON.stringify(p.displayOptions ?? {}).includes(`${version}`),
		);

	it('lists records and routes before agents, and defaults new nodes to records', () => {
		expect(description.version).toEqual([1, 2]);
		expect(description.defaultVersion).toBe(2);
		const v2 = resource(2);
		expect(v2?.default).toBe('record');
		const values = (v2 as { options: Array<{ value: string }> }).options.map((o) => o.value);
		expect(values).toEqual(['record', 'route', 'agent', 'task']);
	});

	it('keeps version 1 workflows on the agent resource', () => {
		expect(resource(1)?.default).toBe('agent');
	});

	it('describes data movement first', () => {
		expect(description.description.toLowerCase()).toMatch(/^send records/);
		expect(description.description).toMatch(/agent/i);
	});

	it('exposes the picker methods', () => {
		const methods = new SchemaBounce().methods;
		expect(typeof methods.loadOptions.getEnvironments).toBe('function');
		expect(typeof methods.loadOptions.getRoutes).toBe('function');
		expect(typeof methods.loadOptions.getWebhookRoutes).toBe('function');
	});
});

describe('SchemaBounceApi credential: one credential', () => {
	it('has no separate ingest key field', () => {
		const names = new SchemaBounceApi().properties.map((p) => p.name);
		expect(names).not.toContain('ingestApiKey');
		expect(names).toEqual(['apiUrl', 'workspaceId', 'clientId', 'clientSecret']);
	});
});

describe('SchemaBounce execute: send records', () => {
	const params = { resource: 'record', operation: 'send', routeId: 'r2' };

	it('sends every input item as one batch and returns one summary item', async () => {
		const { context, requests } = executeContext({
			params,
			items: [{ id: 1 }, { id: 2 }, { id: 3 }],
			responses: [
				tokenResponse,
				{ statusCode: 202, body: { count: 3, event_ids: ['a', 'b', 'c'] } },
			],
		});
		const [out] = await new SchemaBounce().execute.call(context);
		expect(out).toEqual([
			{
				json: { accepted: 3, eventIds: ['a', 'b', 'c'], routeId: 'r2' },
				pairedItem: [{ item: 0 }, { item: 1 }, { item: 2 }],
			},
		]);
		expect(requests).toHaveLength(2);
		expect(requests[1]).toMatchObject({
			method: 'POST',
			url: 'https://api.example.test/ingest/webhook/r2/batch',
			body: [{ id: 1 }, { id: 2 }, { id: 3 }],
		});
		expect(requests[1]?.headers).toMatchObject({ Authorization: `Bearer ${TOKEN}` });
		expect(requests[1]?.headers).not.toHaveProperty('X-API-Key');
	});

	it('names the missing scope and role when ingest answers 403', async () => {
		const { context } = executeContext({
			params,
			responses: [tokenResponse, { statusCode: 403, body: { error: 'forbidden' } }],
		});
		await expect(new SchemaBounce().execute.call(context)).rejects.toThrow(/pipeline:write/);
	});

	it('requires a route', async () => {
		const { context } = executeContext({ params: { ...params, routeId: ' ' }, responses: [] });
		await expect(new SchemaBounce().execute.call(context)).rejects.toThrow('Route is required');
	});
});

describe('SchemaBounce execute: pause and resume a route', () => {
	it.each([
		['pause', 'paused'],
		['resume', 'active'],
	])('%s posts to the v2 route', async (operation, status) => {
		const { context, requests } = executeContext({
			params: { resource: 'route', operation, environmentId: 'env_1', routeId: 'r1' },
			responses: [tokenResponse, { statusCode: 200, body: { status, route_id: 'r1' } }],
		});
		const [out] = await new SchemaBounce().execute.call(context);
		expect(out?.[0]?.json).toEqual({ routeId: 'r1', status, environmentId: 'env_1' });
		expect(requests[1]).toMatchObject({
			method: 'POST',
			url: `https://api.example.test/api/v1/workspaces/ws_test/environments/env_1/v2/routes/r1/${operation}`,
		});
	});
});

describe('SchemaBounce load options', () => {
	function loadContext(responses: Reply[], params: Record<string, unknown> = {}) {
		const h = http(responses);
		const context = {
			getCredentials: async () => ({ ...CREDS }),
			getNode: () => NODE,
			getCurrentNodeParameter: (name: string) => params[name],
			getNodeParameter: (name: string) => params[name],
			helpers: { httpRequest: h.httpRequest },
		} as unknown as ILoadOptionsFunctions;
		return { context, requests: h.requests };
	}

	it('lists environments', async () => {
		const { context } = loadContext([
			tokenResponse,
			{ statusCode: 200, body: [{ id: 'env_1', name: 'prod' }] },
		]);
		await expect(
			new SchemaBounce().methods.loadOptions.getEnvironments.call(context),
		).resolves.toEqual([{ name: 'prod', value: 'env_1' }]);
	});

	it('lists routes of the chosen environment, labelled with their source type', async () => {
		const { context, requests } = loadContext(
			[
				tokenResponse,
				{
					statusCode: 200,
					body: { routes: [{ id: 'r1', name: 'orders', source_type: 'cdc', status: 'active' }] },
				},
			],
			{ environmentId: 'env_1' },
		);
		const out = await new SchemaBounce().methods.loadOptions.getRoutes.call(context);
		expect(out).toEqual([{ name: 'orders (cdc, active)', value: 'r1' }]);
		expect(String(requests[1]?.url)).toContain('/environments/env_1/v2/routes');
	});

	it('lists only webhook routes for Send records', async () => {
		const { context } = loadContext([
			tokenResponse,
			{ statusCode: 200, body: [{ id: 'env_1', name: 'dev' }] },
			{
				statusCode: 200,
				body: {
					routes: [
						{ id: 'r1', name: 'orders', source_type: 'cdc', status: 'active' },
						{ id: 'r2', name: 'inbound', source_type: 'webhook', status: 'active' },
					],
				},
			},
		]);
		const out = await new SchemaBounce().methods.loadOptions.getWebhookRoutes.call(context);
		expect(out).toEqual([{ name: 'inbound (dev)', value: 'r2' }]);
	});
});

describe('SchemaBounceTrigger', () => {
	const trigger = new SchemaBounceTrigger();

	it('is a webhook trigger with the three lifecycle methods', () => {
		expect(trigger.description.group).toEqual(['trigger']);
		expect(trigger.description.displayName).toBe('SchemaBounce Trigger');
		expect(trigger.description.webhooks?.[0]).toMatchObject({
			name: 'default',
			httpMethod: 'POST',
		});
		const methods = trigger.webhookMethods.default;
		expect(Object.keys(methods ?? {}).sort()).toEqual(['checkExists', 'create', 'delete']);
	});

	function hookContext(opts: { responses: Reply[]; staticData?: Record<string, unknown> }) {
		const h = http(opts.responses);
		const staticData = opts.staticData ?? {};
		const context = {
			getCredentials: async () => ({ ...CREDS }),
			getNode: () => NODE,
			getWorkflow: () => ({ id: 'wf_9' }),
			getNodeWebhookUrl: () => 'https://n8n.example.com/webhook/abc',
			getWorkflowStaticData: () => staticData,
			getNodeParameter: (name: string) => ({ environmentId: 'env_1', routeId: 'r1' })[name],
			helpers: { httpRequest: h.httpRequest },
		} as unknown as IHookFunctions;
		return { context, requests: h.requests, staticData };
	}

	it('create subscribes and keeps the ids and secret in static data', async () => {
		const { context, staticData, requests } = hookContext({
			responses: [
				tokenResponse,
				{ statusCode: 201, body: { id: 'sink-1', hmac_secret: 'whsec_x' } },
				{ statusCode: 201, body: { id: 'bind_1' } },
			],
		});
		await expect(trigger.webhookMethods.default?.create?.call(context)).resolves.toBe(true);
		expect(staticData).toMatchObject({
			sinkId: 'sink-1',
			bindingId: 'bind_1',
			secret: 'whsec_x',
			environmentId: 'env_1',
			routeId: 'r1',
			hookUrl: 'https://n8n.example.com/webhook/abc',
		});
		expect((requests[1]?.body as { config: { url: string } }).config.url).toBe(
			'https://n8n.example.com/webhook/abc',
		);
	});

	it('checkExists is true only for the same hook URL and a live destination', async () => {
		const stored = {
			sinkId: 'sink-1',
			bindingId: 'bind_1',
			environmentId: 'env_1',
			routeId: 'r1',
			hookUrl: 'https://n8n.example.com/webhook/abc',
		};
		const live = hookContext({
			staticData: { ...stored },
			responses: [tokenResponse, { statusCode: 200, body: { id: 'sink-1' } }],
		});
		await expect(trigger.webhookMethods.default?.checkExists?.call(live.context)).resolves.toBe(
			true,
		);
		const gone = hookContext({
			staticData: { ...stored },
			responses: [tokenResponse, { statusCode: 404, body: {} }],
		});
		await expect(trigger.webhookMethods.default?.checkExists?.call(gone.context)).resolves.toBe(
			false,
		);
		const otherUrl = hookContext({
			staticData: { ...stored, hookUrl: 'https://n8n.example.com/webhook-test/abc' },
			responses: [],
		});
		await expect(trigger.webhookMethods.default?.checkExists?.call(otherUrl.context)).resolves.toBe(
			false,
		);
		const none = hookContext({ responses: [] });
		await expect(trigger.webhookMethods.default?.checkExists?.call(none.context)).resolves.toBe(
			false,
		);
	});

	it('delete unsubscribes and clears static data', async () => {
		const { context, staticData, requests } = hookContext({
			staticData: {
				sinkId: 'sink-1',
				bindingId: 'bind_1',
				environmentId: 'env_1',
				routeId: 'r1',
				secret: 'whsec_x',
				hookUrl: 'https://n8n.example.com/webhook/abc',
			},
			responses: [tokenResponse, { statusCode: 204, body: '' }, { statusCode: 204, body: '' }],
		});
		await expect(trigger.webhookMethods.default?.delete?.call(context)).resolves.toBe(true);
		expect(requests.map((r) => r.method)).toEqual(['POST', 'DELETE', 'DELETE']);
		expect(staticData).toEqual({});
	});

	function webhookContext(opts: {
		body: unknown;
		raw?: string;
		signature?: string | null;
		events?: string[];
		secret?: string;
	}) {
		const raw = opts.raw ?? JSON.stringify(opts.body);
		const t = Math.floor(Date.now() / 1000);
		const signature =
			opts.signature === undefined
				? `t=${t},v1=${createHmac('sha256', opts.secret ?? 'whsec_x')
						.update(`${t}.${raw}`)
						.digest('hex')}`
				: opts.signature;
		const responded: Array<{ status?: number }> = [];
		const res = {
			status: (code: number) => {
				responded.push({ status: code });
				return { send: () => undefined, end: () => undefined };
			},
		};
		const context = {
			getWorkflowStaticData: () => ({ secret: 'whsec_x' }),
			getNodeParameter: (name: string, fallback?: unknown) =>
				name === 'events' ? (opts.events ?? ['insert', 'update', 'delete']) : fallback,
			getBodyData: () => opts.body,
			getHeaderData: () => (signature === null ? {} : { 'x-schemabounce-signature': signature }),
			getRequestObject: () => ({ rawBody: Buffer.from(raw) }),
			getResponseObject: () => res,
			helpers: { returnJsonArray: (items: unknown[]) => items.map((json) => ({ json })) },
		} as unknown as IWebhookFunctions;
		return { context, responded };
	}

	it('emits one item per event of a signed delivery', async () => {
		const event = { id: 'e1', event_type: 'insert', table: 'orders', payload: { id: 7 } };
		const { context } = webhookContext({ body: event });
		const out = await trigger.webhook.call(context);
		expect(out.workflowData?.[0]).toEqual([{ json: event }]);
	});

	it('emits each event of a batch delivery', async () => {
		const { context } = webhookContext({
			body: [
				{ id: 'e1', event_type: 'insert' },
				{ id: 'e2', event_type: 'update' },
			],
		});
		const out = await trigger.webhook.call(context);
		expect(out.workflowData?.[0]).toHaveLength(2);
	});

	it('drops operations the node was not set to listen for', async () => {
		const { context } = webhookContext({
			body: { id: 'e1', event_type: 'delete' },
			events: ['insert'],
		});
		const out = await trigger.webhook.call(context);
		expect(out.workflowData?.[0] ?? []).toEqual([]);
	});

	it('answers 401 and emits nothing for a missing or wrong signature', async () => {
		for (const signature of [null, 'garbage', 't=1,v1=00']) {
			const { context, responded } = webhookContext({ body: { id: 'e1' }, signature });
			const out = await trigger.webhook.call(context);
			expect(out.noWebhookResponse).toBe(true);
			expect(out.workflowData).toBeUndefined();
			expect(responded[0]?.status).toBe(401);
		}
	});
});
