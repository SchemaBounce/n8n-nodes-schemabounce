import { createHmac, timingSafeEqual } from 'node:crypto';
import {
	asRecord,
	detailOf,
	type ClientDeps,
	type HttpResponse,
	type SchemaBounceCredentials,
} from './client';
import { asNodeError, failure } from './errors';

// Pipeline calls. Casing follows the Go structs' json tags, checked against
// core-api: sinks, bindings and routes are snake_case, the environment list is
// a bare array, and the A2A calls elsewhere are camelCase.
//   sinks:    environment_sink_handlers.go, models.CreateEnvironmentSinkRequest
//   bindings: pipeline_route_handler.go, models.AddSinkBindingRequest
//   routes:   models.PipelineRouteV2 (list: { routes, total })
//   ingest:   pipeline_ingest_handler.go (POST /ingest/webhook/:routeId[/batch])

export const MAX_BATCH = 1000;
const SIGNATURE_TOLERANCE_SEC = 300;

export interface EnvironmentSummary {
	id: string;
	name: string;
}

export interface RouteSummary {
	id: string;
	name: string;
	sourceType: string;
	status: string;
}

export interface HookSubscription {
	sinkId: string;
	bindingId: string;
	secret: string;
}

const TIMEOUT_MS = 30_000;

function workspaceBase(creds: SchemaBounceCredentials): string {
	return `${creds.apiUrl}/api/v1/workspaces/${encodeURIComponent(creds.workspaceId)}`;
}

function envBase(creds: SchemaBounceCredentials, environmentId: string): string {
	return `${workspaceBase(creds)}/environments/${encodeURIComponent(environmentId)}`;
}

function bearer(token: string): Record<string, string> {
	return { Accept: 'application/json', Authorization: `Bearer ${token}` };
}

function isOk(response: HttpResponse): boolean {
	return response.statusCode >= 200 && response.statusCode < 300;
}

function httpFailure(deps: ClientDeps, what: string, response: HttpResponse) {
	const detail = detailOf(asRecord(response.body));
	return failure(
		deps.node,
		detail ? `${what} failed: ${detail}` : `${what} failed with HTTP ${response.statusCode}`,
		'http_error',
		{ status: response.statusCode },
	);
}

export async function listEnvironments(
	deps: ClientDeps,
	creds: SchemaBounceCredentials,
	token: string,
): Promise<EnvironmentSummary[]> {
	const response = await deps.http({
		method: 'GET',
		url: `${workspaceBase(creds)}/environments`,
		headers: bearer(token),
		timeoutMs: TIMEOUT_MS,
	});
	if (!isOk(response)) throw httpFailure(deps, 'Listing environments', response);
	const entries = Array.isArray(response.body) ? (response.body as unknown[]) : [];
	return entries.flatMap((entry) => {
		const env = asRecord(entry);
		const id = env?.id;
		if (typeof id !== 'string' || id === '') return [];
		const name = env?.name;
		return [{ id, name: typeof name === 'string' && name !== '' ? name : id }];
	});
}

export async function listRoutes(
	deps: ClientDeps,
	creds: SchemaBounceCredentials,
	token: string,
	environmentId: string,
): Promise<RouteSummary[]> {
	const response = await deps.http({
		method: 'GET',
		url: `${envBase(creds, environmentId)}/v2/routes`,
		headers: bearer(token),
		timeoutMs: TIMEOUT_MS,
	});
	if (!isOk(response)) throw httpFailure(deps, 'Listing pipeline routes', response);
	const routes = asRecord(response.body)?.routes;
	return (Array.isArray(routes) ? (routes as unknown[]) : []).flatMap((entry) => {
		const route = asRecord(entry);
		const id = route?.id;
		if (typeof id !== 'string' || id === '') return [];
		const str = (value: unknown, fallback: string) =>
			typeof value === 'string' && value !== '' ? value : fallback;
		return [
			{
				id,
				name: str(route?.name, id),
				sourceType: str(route?.source_type, ''),
				status: str(route?.status, ''),
			},
		];
	});
}

async function deleteSink(
	deps: ClientDeps,
	creds: SchemaBounceCredentials,
	token: string,
	environmentId: string,
	sinkId: string,
): Promise<void> {
	const response = await deps.http({
		method: 'DELETE',
		url: `${envBase(creds, environmentId)}/sinks/${encodeURIComponent(sinkId)}`,
		headers: bearer(token),
		timeoutMs: TIMEOUT_MS,
	});
	if (isOk(response) || response.statusCode === 404) return;
	throw httpFailure(deps, 'Deleting the webhook destination', response);
}

// subscribeHook makes SchemaBounce deliver a route's events to hookUrl: it
// creates a webhook destination (sink) in the route's environment and binds it
// to the route. The destination signs deliveries (auth_type hmac) and the
// secret is returned once, so the caller must keep it. One event per request,
// flushed every second. If the bind fails, the new destination is removed.
export async function subscribeHook(
	deps: ClientDeps,
	creds: SchemaBounceCredentials,
	token: string,
	input: { environmentId: string; routeId: string; hookUrl: string; name: string },
): Promise<HookSubscription> {
	const base = envBase(creds, input.environmentId);
	const created = await deps.http({
		method: 'POST',
		url: `${base}/sinks`,
		headers: bearer(token),
		body: {
			name: input.name,
			sink_type: 'webhook',
			config: {
				url: input.hookUrl,
				method: 'POST',
				auth_type: 'hmac',
				batch_events: false,
				verify_tls: true,
				include_payload: true,
			},
			batch_size: 1,
			flush_interval: '1s',
		},
		timeoutMs: TIMEOUT_MS,
	});
	if (!isOk(created)) throw httpFailure(deps, 'Creating the webhook destination', created);
	const sink = asRecord(created.body);
	const sinkId = sink?.id;
	if (typeof sinkId !== 'string' || sinkId === '') {
		throw failure(deps.node, 'SchemaBounce returned no destination ID', 'a2a_result_missing');
	}
	const secret = sink?.hmac_secret;
	try {
		if (typeof secret !== 'string' || secret === '') {
			throw failure(
				deps.node,
				'SchemaBounce returned no signing secret for the webhook destination',
				'secret_missing',
			);
		}
		const bound = await deps.http({
			method: 'POST',
			url: `${base}/v2/routes/${encodeURIComponent(input.routeId)}/sinks`,
			headers: bearer(token),
			body: { sink_id: sinkId },
			timeoutMs: TIMEOUT_MS,
		});
		if (!isOk(bound)) throw httpFailure(deps, 'Binding the destination to the route', bound);
		const bindingId = asRecord(bound.body)?.id;
		if (typeof bindingId !== 'string' || bindingId === '') {
			throw failure(deps.node, 'SchemaBounce returned no binding ID', 'a2a_result_missing');
		}
		return { sinkId, bindingId, secret };
	} catch (error) {
		await deleteSink(deps, creds, token, input.environmentId, sinkId).catch(() => undefined);
		throw asNodeError(deps.node, error);
	}
}

// unsubscribeHook undoes subscribeHook. Deleting a binding needs the
// pipeline:delete permission, which no service account scope grants, so a 403
// falls back to disabling the binding; deleting the destination then removes
// it (SchemaBounce deletes a destination's bindings with it). A 404 means it
// is already gone.
export async function unsubscribeHook(
	deps: ClientDeps,
	creds: SchemaBounceCredentials,
	token: string,
	input: { environmentId: string; routeId: string; sinkId: string; bindingId: string },
): Promise<void> {
	const base = envBase(creds, input.environmentId);
	const bindingUrl = `${base}/v2/routes/${encodeURIComponent(input.routeId)}/sinks/${encodeURIComponent(input.bindingId)}`;
	const removed = await deps.http({
		method: 'DELETE',
		url: bindingUrl,
		headers: bearer(token),
		timeoutMs: TIMEOUT_MS,
	});
	if (removed.statusCode === 403) {
		await deps.http({
			method: 'PUT',
			url: bindingUrl,
			headers: bearer(token),
			body: { enabled: false },
			timeoutMs: TIMEOUT_MS,
		});
	} else if (!isOk(removed) && removed.statusCode !== 404) {
		throw httpFailure(deps, 'Removing the destination from the route', removed);
	}
	await deleteSink(deps, creds, token, input.environmentId, input.sinkId);
}

export async function sinkExists(
	deps: ClientDeps,
	creds: SchemaBounceCredentials,
	token: string,
	environmentId: string,
	sinkId: string,
): Promise<boolean> {
	const response = await deps.http({
		method: 'GET',
		url: `${envBase(creds, environmentId)}/sinks/${encodeURIComponent(sinkId)}`,
		headers: bearer(token),
		timeoutMs: TIMEOUT_MS,
	});
	if (response.statusCode === 404) return false;
	if (!isOk(response)) throw httpFailure(deps, 'Reading the webhook destination', response);
	return true;
}

export async function setRouteStatus(
	deps: ClientDeps,
	creds: SchemaBounceCredentials,
	token: string,
	input: { environmentId: string; routeId: string; action: 'pause' | 'resume' },
): Promise<{ routeId: string; status: string }> {
	const response = await deps.http({
		method: 'POST',
		url: `${envBase(creds, input.environmentId)}/v2/routes/${encodeURIComponent(input.routeId)}/${input.action}`,
		headers: bearer(token),
		timeoutMs: TIMEOUT_MS,
	});
	if (!isOk(response)) {
		throw httpFailure(
			deps,
			input.action === 'pause' ? 'Pausing the route' : 'Resuming the route',
			response,
		);
	}
	const body = asRecord(response.body);
	const status = body?.status;
	const routeId = body?.route_id;
	return {
		routeId: typeof routeId === 'string' && routeId !== '' ? routeId : input.routeId,
		status: typeof status === 'string' ? status : '',
	};
}

// sendRecords pushes JSON records into a route whose source is an inbound
// webhook. The ingest endpoint accepts the service account's own access token
// as a bearer, so Send uses the same credential as every other operation. The
// token needs the pipeline:write scope, a role that allows pipeline
// management, and the route must be in the token's workspace.
export async function sendRecords(
	deps: ClientDeps,
	creds: SchemaBounceCredentials,
	token: string,
	input: { routeId: string; records: unknown[] },
): Promise<{ accepted: number; eventIds: string[] }> {
	if (input.records.length === 0) {
		throw failure(deps.node, 'Send at least one record', 'invalid_input');
	}
	let accepted = 0;
	const eventIds: string[] = [];
	for (let start = 0; start < input.records.length; start += MAX_BATCH) {
		const chunk = input.records.slice(start, start + MAX_BATCH);
		const response = await deps.http({
			method: 'POST',
			url: `${creds.apiUrl}/ingest/webhook/${encodeURIComponent(input.routeId)}/batch`,
			headers: bearer(token),
			body: chunk,
			timeoutMs: TIMEOUT_MS,
		});
		if (response.statusCode === 401) {
			throw failure(
				deps.node,
				'SchemaBounce rejected the service account token for Send records. Use a workspace service account (not a person or an agent-only account) with the pipeline:write scope.',
				'http_error',
				{ status: response.statusCode },
			);
		}
		if (response.statusCode === 403) {
			throw failure(
				deps.node,
				"SchemaBounce refused Send records. The service account needs the pipeline:write scope and a role that allows pipeline management, and the route must be in the credential's workspace.",
				'http_error',
				{ status: response.statusCode },
			);
		}
		if (!isOk(response)) throw httpFailure(deps, 'Sending records', response);
		const body = asRecord(response.body);
		const count = body?.count;
		accepted += typeof count === 'number' ? count : chunk.length;
		const ids = body?.event_ids;
		if (Array.isArray(ids))
			eventIds.push(...ids.filter((id): id is string => typeof id === 'string'));
	}
	return { accepted, eventIds };
}

// verifySignature checks the X-SchemaBounce-Signature header the webhook
// destination adds: `t=<unix seconds>,v1=<hex>`, where v1 is
// HMAC-SHA256(secret, "<t>.<body>"). A timestamp more than five minutes from
// now is refused, so a captured delivery cannot be replayed later.
export function verifySignature(
	secret: string,
	header: string | undefined,
	rawBody: string,
	nowMs: number,
): boolean {
	if (!header) return false;
	const parts = Object.fromEntries(
		header.split(',').map((part) => {
			const index = part.indexOf('=');
			return index < 0
				? [part.trim(), '']
				: [part.slice(0, index).trim(), part.slice(index + 1).trim()];
		}),
	) as Record<string, string>;
	const timestamp = Number(parts.t);
	const given = parts.v1;
	if (!Number.isFinite(timestamp) || !given) return false;
	if (Math.abs(nowMs / 1000 - timestamp) > SIGNATURE_TOLERANCE_SEC) return false;
	const expected = createHmac('sha256', secret).update(`${parts.t}.${rawBody}`).digest('hex');
	const a = Buffer.from(given, 'utf8');
	const b = Buffer.from(expected, 'utf8');
	return a.length === b.length && timingSafeEqual(a, b);
}

// normalizeDelivery turns a webhook delivery into a list of events: one event
// object, an array of them, or the { events: [...] } envelope a destination
// sends when it is set to include metadata.
export function normalizeDelivery(body: unknown): Array<Record<string, unknown>> {
	const list = Array.isArray(body)
		? body
		: Array.isArray(asRecord(body)?.events)
			? (asRecord(body)?.events as unknown[])
			: [body];
	return list.flatMap((entry) => {
		const event =
			entry !== null && typeof entry === 'object' && !Array.isArray(entry)
				? (entry as Record<string, unknown>)
				: undefined;
		return event ? [event] : [];
	});
}
