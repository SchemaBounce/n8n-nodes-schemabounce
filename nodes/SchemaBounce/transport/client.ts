import type { INode } from 'n8n-workflow';
import { codeOf, failure } from './errors';
import {
	A2A_ERROR_CODE_CONTEXT_BUSY,
	A2A_ERROR_CODE_CONVERSATION_UNAVAILABLE,
	type A2ATask,
	type JsonRpcResponse,
} from './wire';

export interface SchemaBounceCredentials {
	apiUrl: string;
	workspaceId: string;
	clientId: string;
	clientSecret: string;
	// Only Send records uses it: the ingest endpoint takes an ingest key, not
	// the service account token.
	ingestApiKey?: string;
}

export interface HttpRequest {
	method: 'GET' | 'POST' | 'PUT' | 'DELETE';
	url: string;
	headers?: Record<string, string>;
	// An object is sent as JSON. A string is sent as-is.
	body?: Record<string, unknown> | unknown[] | string;
	auth?: { username: string; password: string };
	timeoutMs?: number;
}

export interface HttpResponse {
	statusCode: number;
	body: unknown;
}

// The node supplies this from `this.helpers.httpRequest`. Tests supply a mock.
// It must resolve for every HTTP status and reject only on transport failure.
export type HttpFn = (request: HttpRequest) => Promise<HttpResponse>;

// What the client needs from its caller: an HTTP function and the node that
// owns any error it raises.
export interface ClientDeps {
	http: HttpFn;
	node: INode;
}

const REQUEST_TIMEOUT_MS = 30_000;

function isLoopback(hostname: string): boolean {
	return (
		hostname === 'localhost' ||
		hostname === '127.0.0.1' ||
		hostname === '::1' ||
		hostname === '[::1]'
	);
}

function requiredString(
	node: INode,
	values: Record<string, unknown>,
	key: string,
	label: string,
): string {
	const value = values[key];
	if (typeof value !== 'string' || value.trim() === '') {
		throw failure(node, `${label} is required`, 'invalid_credentials');
	}
	return value.trim();
}

// parseCredentials validates what the credential form collected. It never
// echoes the secret.
export function parseCredentials(
	node: INode,
	values: Record<string, unknown>,
): SchemaBounceCredentials {
	const apiUrlValue = requiredString(node, values, 'apiUrl', 'API URL');
	let url: URL;
	try {
		url = new URL(apiUrlValue);
	} catch {
		throw failure(node, 'API URL must be a valid URL', 'invalid_credentials');
	}
	if (url.protocol !== 'https:' && !(url.protocol === 'http:' && isLoopback(url.hostname))) {
		throw failure(
			node,
			'API URL must use HTTPS, except http://localhost and http://127.0.0.1 for local development',
			'invalid_credentials',
		);
	}
	return {
		apiUrl: `${url.origin}${url.pathname.replace(/\/+$/, '')}`,
		workspaceId: requiredString(node, values, 'workspaceId', 'Workspace ID'),
		clientId: requiredString(node, values, 'clientId', 'Client ID'),
		clientSecret: requiredString(node, values, 'clientSecret', 'Client Secret'),
		...(typeof values.ingestApiKey === 'string' && values.ingestApiKey.trim()
			? { ingestApiKey: values.ingestApiKey.trim() }
			: {}),
	};
}

export function asRecord(value: unknown): Record<string, unknown> | undefined {
	if (typeof value === 'string') {
		try {
			const parsed: unknown = JSON.parse(value);
			return parsed !== null && typeof parsed === 'object'
				? (parsed as Record<string, unknown>)
				: undefined;
		} catch {
			return undefined;
		}
	}
	return value !== null && typeof value === 'object'
		? (value as Record<string, unknown>)
		: undefined;
}

export function detailOf(body: Record<string, unknown> | undefined): string | undefined {
	const detail = body?.error_description ?? body?.message ?? body?.error;
	const text = typeof detail === 'string' && detail.trim() ? detail.trim() : undefined;
	const permission = body?.required_permission;
	return text && typeof permission === 'string' && permission
		? `${text} (needs ${permission})`
		: text;
}

export async function exchangeToken(
	deps: ClientDeps,
	creds: SchemaBounceCredentials,
): Promise<string> {
	const response = await deps.http({
		method: 'POST',
		url: `${creds.apiUrl}/api/v1/oauth/token`,
		headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
		body: 'grant_type=client_credentials',
		auth: { username: creds.clientId, password: creds.clientSecret },
		timeoutMs: REQUEST_TIMEOUT_MS,
	});
	const body = asRecord(response.body);
	if (response.statusCode < 200 || response.statusCode >= 300) {
		const detail = detailOf(body);
		throw failure(
			deps.node,
			detail
				? `SchemaBounce token exchange failed: ${detail}`
				: `SchemaBounce token exchange failed with HTTP ${response.statusCode}`,
			'token_exchange_failed',
			{ status: response.statusCode },
		);
	}
	const token = body?.access_token;
	if (typeof token !== 'string' || token === '') {
		throw failure(
			deps.node,
			'SchemaBounce token exchange returned no access token',
			'token_missing',
		);
	}
	return token;
}

export async function rpc<T>(
	deps: ClientDeps,
	creds: SchemaBounceCredentials,
	token: string,
	agentId: string,
	method: string,
	params: Record<string, unknown>,
): Promise<T> {
	const response = await deps.http({
		method: 'POST',
		url: `${creds.apiUrl}/api/v1/a2a/${encodeURIComponent(creds.workspaceId)}/${encodeURIComponent(agentId)}`,
		headers: { Accept: 'application/json', Authorization: `Bearer ${token}` },
		body: { jsonrpc: '2.0', id: 1, method, params },
		timeoutMs: REQUEST_TIMEOUT_MS,
	});
	// The server answers most JSON-RPC errors with a non-2xx status and a
	// structured body, so read the body before judging the status.
	const payload = asRecord(response.body) as JsonRpcResponse<T> | undefined;
	if (payload?.error) {
		throw failure(deps.node, payload.error.message, `a2a_${payload.error.code}`, {
			status: response.statusCode,
		});
	}
	if (response.statusCode < 200 || response.statusCode >= 300) {
		const detail = detailOf(payload as unknown as Record<string, unknown> | undefined);
		throw failure(
			deps.node,
			detail ? `${method} failed: ${detail}` : `${method} failed with HTTP ${response.statusCode}`,
			'http_error',
			{ status: response.statusCode },
		);
	}
	if (payload?.result === undefined) {
		throw failure(deps.node, `${method} returned no result`, 'a2a_result_missing');
	}
	return payload.result;
}

export function isContextBusy(error: unknown): boolean {
	return codeOf(error) === `a2a_${A2A_ERROR_CODE_CONTEXT_BUSY}`;
}

export function isConversationUnavailable(error: unknown): boolean {
	return codeOf(error) === `a2a_${A2A_ERROR_CODE_CONVERSATION_UNAVAILABLE}`;
}

export function sendMessage(
	deps: ClientDeps,
	creds: SchemaBounceCredentials,
	token: string,
	agentId: string,
	input: { text: string; contextId?: string; externalId: string },
): Promise<A2ATask> {
	return rpc<A2ATask>(deps, creds, token, agentId, 'message/send', {
		message: {
			role: 'user',
			parts: [{ text: { text: input.text } }],
			...(input.contextId ? { contextId: input.contextId } : {}),
		},
		// "n8n" is in the server's closed set of externalRef sources. Servers
		// released before that change reject it with a 400.
		metadata: { externalRef: { source: 'n8n', externalId: input.externalId } },
	});
}

export function getTask(
	deps: ClientDeps,
	creds: SchemaBounceCredentials,
	token: string,
	agentId: string,
	taskId: string,
): Promise<A2ATask> {
	return rpc<A2ATask>(deps, creds, token, agentId, 'tasks/get', { taskId });
}

export function cancelTask(
	deps: ClientDeps,
	creds: SchemaBounceCredentials,
	token: string,
	agentId: string,
	taskId: string,
): Promise<A2ATask> {
	return rpc<A2ATask>(deps, creds, token, agentId, 'tasks/cancel', { taskId });
}

export interface AgentSummary {
	agentId: string;
	name: string;
}

// listAgents reads the workspace's agent roster for the dropdown. It needs the
// service account to hold agent view access; callers treat a failure as "no
// list" and let the user type an agent ID.
export async function listAgents(
	deps: ClientDeps,
	creds: SchemaBounceCredentials,
	token: string,
): Promise<AgentSummary[]> {
	const response = await deps.http({
		method: 'GET',
		url: `${creds.apiUrl}/api/v1/workspaces/${encodeURIComponent(creds.workspaceId)}/agent-data-layer/data/agents?view=slim`,
		headers: { Accept: 'application/json', Authorization: `Bearer ${token}` },
		timeoutMs: REQUEST_TIMEOUT_MS,
	});
	if (response.statusCode < 200 || response.statusCode >= 300) {
		throw failure(
			deps.node,
			`Listing agents failed with HTTP ${response.statusCode}`,
			'http_error',
			{ status: response.statusCode },
		);
	}
	const body = asRecord(response.body);
	const data = asRecord(body?.data) ?? body;
	const agents = Array.isArray(data?.agents) ? (data.agents as unknown[]) : [];
	return agents.flatMap((entry) => {
		const agent = asRecord(entry);
		const agentId = agent?.agentId;
		if (typeof agentId !== 'string' || agentId === '') return [];
		const name = agent?.name;
		return [{ agentId, name: typeof name === 'string' && name !== '' ? name : agentId }];
	});
}
