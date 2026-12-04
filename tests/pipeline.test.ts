import { createHmac } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { codeOf } from '../nodes/SchemaBounce/transport/errors';
import {
	listEnvironments,
	listRoutes,
	normalizeDelivery,
	sendRecords,
	setRouteStatus,
	subscribeHook,
	unsubscribeHook,
	verifySignature,
} from '../nodes/SchemaBounce/transport/pipeline';
import { CREDS, NODE, TOKEN, scriptedHttp } from './helpers';

const BASE = 'https://api.example.test/api/v1/workspaces/ws_test';
const auth = { Authorization: `Bearer ${TOKEN}` };

describe('listEnvironments and listRoutes', () => {
	it('reads the environment array', async () => {
		const { http, calls } = scriptedHttp([
			{
				statusCode: 200,
				body: [{ id: 'env_1', name: 'prod' }, { id: 'env_2' }, { name: 'no id' }],
			},
		]);
		const envs = await listEnvironments({ http, node: NODE }, CREDS, TOKEN);
		expect(envs).toEqual([
			{ id: 'env_1', name: 'prod' },
			{ id: 'env_2', name: 'env_2' },
		]);
		expect(calls[0]).toMatchObject({ method: 'GET', url: `${BASE}/environments` });
		expect(calls[0]?.headers).toMatchObject(auth);
	});

	it('lists v2 routes of an environment and keeps the source type', async () => {
		const { http, calls } = scriptedHttp([
			{
				statusCode: 200,
				body: {
					routes: [
						{ id: 'r1', name: 'orders', source_type: 'cdc', status: 'active' },
						{ id: 'r2', name: 'inbound', source_type: 'webhook', status: 'paused' },
					],
					total: 2,
				},
			},
		]);
		const routes = await listRoutes({ http, node: NODE }, CREDS, TOKEN, 'env_1');
		expect(routes).toEqual([
			{ id: 'r1', name: 'orders', sourceType: 'cdc', status: 'active' },
			{ id: 'r2', name: 'inbound', sourceType: 'webhook', status: 'paused' },
		]);
		expect(calls[0]?.url).toBe(`${BASE}/environments/env_1/v2/routes`);
	});

	it('names the missing permission on a 403', async () => {
		const { http } = scriptedHttp([
			{
				statusCode: 403,
				body: { error: 'insufficient_scope', required_permission: 'pipeline:view' },
			},
		]);
		const error = await listRoutes({ http, node: NODE }, CREDS, TOKEN, 'env_1').catch(
			(e: unknown) => e,
		);
		expect(codeOf(error)).toBe('http_error');
		expect((error as Error).message).toContain('pipeline:view');
	});
});

describe('subscribeHook', () => {
	it('creates an hmac webhook sink, then binds it to the route', async () => {
		const { http, calls } = scriptedHttp([
			{ statusCode: 201, body: { id: 'sink-uuid', hmac_secret: 'whsec_abc', status: 'active' } },
			{ statusCode: 201, body: { id: 'bind_1', sink_id: 'sink-uuid' } },
		]);
		const out = await subscribeHook({ http, node: NODE }, CREDS, TOKEN, {
			environmentId: 'env_1',
			routeId: 'r1',
			hookUrl: 'https://n8n.example.com/webhook/abc',
			name: 'n8n wf_9',
		});
		expect(out).toEqual({ sinkId: 'sink-uuid', bindingId: 'bind_1', secret: 'whsec_abc' });
		expect(calls[0]).toMatchObject({ method: 'POST', url: `${BASE}/environments/env_1/sinks` });
		expect(calls[0]?.body).toEqual({
			name: 'n8n wf_9',
			sink_type: 'webhook',
			config: {
				url: 'https://n8n.example.com/webhook/abc',
				method: 'POST',
				auth_type: 'hmac',
				batch_events: false,
				verify_tls: true,
				include_payload: true,
			},
			batch_size: 1,
			flush_interval: '1s',
		});
		expect(calls[1]).toMatchObject({
			method: 'POST',
			url: `${BASE}/environments/env_1/v2/routes/r1/sinks`,
		});
		expect(calls[1]?.body).toEqual({ sink_id: 'sink-uuid' });
	});

	it('deletes the sink it created when the bind fails', async () => {
		const { http, calls } = scriptedHttp([
			{ statusCode: 201, body: { id: 'sink-uuid', hmac_secret: 'whsec_abc' } },
			{ statusCode: 404, body: { error: 'route not found' } },
			{ statusCode: 204, body: '' },
		]);
		await expect(
			subscribeHook({ http, node: NODE }, CREDS, TOKEN, {
				environmentId: 'env_1',
				routeId: 'r1',
				hookUrl: 'https://n8n.example.com/webhook/abc',
				name: 'x',
			}),
		).rejects.toThrow(/route not found/);
		expect(calls[2]).toMatchObject({
			method: 'DELETE',
			url: `${BASE}/environments/env_1/sinks/sink-uuid`,
		});
	});

	it('refuses a response with no signing secret', async () => {
		const { http, calls } = scriptedHttp([
			{ statusCode: 201, body: { id: 'sink-uuid' } },
			{ statusCode: 204, body: '' },
		]);
		await expect(
			subscribeHook({ http, node: NODE }, CREDS, TOKEN, {
				environmentId: 'env_1',
				routeId: 'r1',
				hookUrl: 'https://n8n.example.com/webhook/abc',
				name: 'x',
			}),
		).rejects.toThrow(/signing secret/);
		expect(calls[1]?.method).toBe('DELETE');
	});
});

describe('unsubscribeHook', () => {
	const ids = { environmentId: 'env_1', routeId: 'r1', sinkId: 'sink-uuid', bindingId: 'bind_1' };

	it('removes the binding, then the sink', async () => {
		const { http, calls } = scriptedHttp([
			{ statusCode: 204, body: '' },
			{ statusCode: 204, body: '' },
		]);
		await unsubscribeHook({ http, node: NODE }, CREDS, TOKEN, ids);
		expect(calls.map((c) => `${c.method} ${c.url.replace(BASE, '')}`)).toEqual([
			'DELETE /environments/env_1/v2/routes/r1/sinks/bind_1',
			'DELETE /environments/env_1/sinks/sink-uuid',
		]);
	});

	it('disables the binding when a service account may not delete it, then deletes the sink', async () => {
		const { http, calls } = scriptedHttp([
			{
				statusCode: 403,
				body: { error: 'insufficient_scope', required_permission: 'pipeline:delete' },
			},
			{ statusCode: 200, body: { id: 'bind_1', enabled: false } },
			{ statusCode: 204, body: '' },
		]);
		await unsubscribeHook({ http, node: NODE }, CREDS, TOKEN, ids);
		expect(calls[1]).toMatchObject({ method: 'PUT', body: { enabled: false } });
		expect(calls[2]?.method).toBe('DELETE');
	});

	it('treats 404 as already gone', async () => {
		const { http } = scriptedHttp([
			{ statusCode: 404, body: { error: 'sink binding not found' } },
			{ statusCode: 404, body: { error: 'sink not found' } },
		]);
		await expect(unsubscribeHook({ http, node: NODE }, CREDS, TOKEN, ids)).resolves.toBeUndefined();
	});

	it('fails when the sink cannot be deleted', async () => {
		const { http } = scriptedHttp([
			{ statusCode: 204, body: '' },
			{ statusCode: 500, body: { error: 'boom' } },
		]);
		await expect(unsubscribeHook({ http, node: NODE }, CREDS, TOKEN, ids)).rejects.toThrow(
			/boom|HTTP 500/,
		);
	});
});

describe('setRouteStatus', () => {
	it.each(['pause', 'resume'] as const)('posts %s to the v2 route', async (action) => {
		const { http, calls } = scriptedHttp([
			{
				statusCode: 200,
				body: { status: action === 'pause' ? 'paused' : 'active', route_id: 'r1' },
			},
		]);
		const out = await setRouteStatus({ http, node: NODE }, CREDS, TOKEN, {
			environmentId: 'env_1',
			routeId: 'r1',
			action,
		});
		expect(out).toEqual({ routeId: 'r1', status: action === 'pause' ? 'paused' : 'active' });
		expect(calls[0]).toMatchObject({
			method: 'POST',
			url: `${BASE}/environments/env_1/v2/routes/r1/${action}`,
		});
	});
});

describe('sendRecords', () => {
	it('posts the batch with the service account bearer token and no ingest key', async () => {
		const { http, calls } = scriptedHttp([
			{ statusCode: 202, body: { status: 'accepted', count: 2, event_ids: ['e1', 'e2'] } },
		]);
		const out = await sendRecords({ http, node: NODE }, CREDS, TOKEN, {
			routeId: 'r2',
			records: [{ id: 1 }, { id: 2 }],
		});
		expect(out).toEqual({ accepted: 2, eventIds: ['e1', 'e2'] });
		expect(calls[0]).toMatchObject({
			method: 'POST',
			url: 'https://api.example.test/ingest/webhook/r2/batch',
			body: [{ id: 1 }, { id: 2 }],
		});
		expect(calls[0]?.headers).toMatchObject({ Authorization: `Bearer ${TOKEN}` });
		expect(calls[0]?.headers).not.toHaveProperty('X-API-Key');
	});

	it('splits more than 1000 records into batches', async () => {
		const records = Array.from({ length: 2300 }, (_, i) => ({ i }));
		const { http, calls } = scriptedHttp([
			{ statusCode: 202, body: { count: 1000, event_ids: ['a'] } },
			{ statusCode: 202, body: { count: 1000, event_ids: ['b'] } },
			{ statusCode: 202, body: { count: 300, event_ids: ['c'] } },
		]);
		const out = await sendRecords({ http, node: NODE }, CREDS, TOKEN, {
			routeId: 'r2',
			records,
		});
		expect(calls.map((c) => (c.body as unknown[]).length)).toEqual([1000, 1000, 300]);
		expect(out).toEqual({ accepted: 2300, eventIds: ['a', 'b', 'c'] });
	});

	it('requires at least one record', async () => {
		const { http } = scriptedHttp([]);
		await expect(
			sendRecords({ http, node: NODE }, CREDS, TOKEN, { routeId: 'r2', records: [] }),
		).rejects.toThrow(/at least one record/);
	});

	it('names the missing scope and role on a 403', async () => {
		const { http } = scriptedHttp([{ statusCode: 403, body: { error: 'forbidden' } }]);
		const error = (await sendRecords({ http, node: NODE }, CREDS, TOKEN, {
			routeId: 'r2',
			records: [{ a: 1 }],
		}).catch((e: unknown) => e)) as Error;
		expect(codeOf(error)).toBe('http_error');
		expect(error.message).toMatch(/pipeline:write/);
		expect(error.message).toMatch(/role/i);
		expect(error.message).toMatch(/workspace/i);
		expect(JSON.stringify(error, Object.getOwnPropertyNames(error))).not.toContain(TOKEN);
	});

	it('explains a 401 as a rejected service account token', async () => {
		const { http } = scriptedHttp([{ statusCode: 401, body: { error: 'unauthorized' } }]);
		const error = (await sendRecords({ http, node: NODE }, CREDS, TOKEN, {
			routeId: 'r2',
			records: [{ a: 1 }],
		}).catch((e: unknown) => e)) as Error;
		expect(codeOf(error)).toBe('http_error');
		expect(error.message).toMatch(/service account/i);
		expect(error.message).toMatch(/pipeline:write/);
		expect(JSON.stringify(error, Object.getOwnPropertyNames(error))).not.toContain(TOKEN);
	});
});

describe('verifySignature', () => {
	const secret = 'whsec_test';
	const body = '{"id":"e1"}';
	const now = 1_800_000_000_000;
	const sign = (t: number, text = body, key = secret) =>
		`t=${t},v1=${createHmac('sha256', key).update(`${t}.${text}`).digest('hex')}`;

	it('accepts a fresh, correct signature', () => {
		expect(verifySignature(secret, sign(now / 1000), body, now)).toBe(true);
	});

	it('rejects a wrong secret, a changed body, a stale timestamp and junk', () => {
		expect(verifySignature(secret, sign(now / 1000, body, 'other'), body, now)).toBe(false);
		expect(verifySignature(secret, sign(now / 1000), '{"id":"e2"}', now)).toBe(false);
		expect(verifySignature(secret, sign(now / 1000 - 3600), body, now)).toBe(false);
		expect(verifySignature(secret, 'garbage', body, now)).toBe(false);
		expect(verifySignature(secret, undefined, body, now)).toBe(false);
	});
});

describe('normalizeDelivery', () => {
	it('wraps a single event and unwraps a batch', () => {
		expect(normalizeDelivery({ id: 'e1', event_type: 'insert' })).toEqual([
			{ id: 'e1', event_type: 'insert' },
		]);
		expect(normalizeDelivery([{ id: 'e1' }, { id: 'e2' }])).toHaveLength(2);
		expect(normalizeDelivery({ events: [{ id: 'e1' }], count: 1 })).toEqual([{ id: 'e1' }]);
		expect(normalizeDelivery('nope')).toEqual([]);
	});
});
