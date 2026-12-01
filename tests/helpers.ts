import type { INode } from 'n8n-workflow';
import type { HttpFn, HttpRequest, HttpResponse, SchemaBounceCredentials } from '../nodes/SchemaBounce/transport/client';

export const CREDS: SchemaBounceCredentials = {
	apiUrl: 'https://api.example.test',
	workspaceId: 'ws_test',
	clientId: 'svc_test_id',
	clientSecret: 'sb_sa_super_secret_value',
};

export const NODE = { name: 'SchemaBounce', type: 'schemaBounce', typeVersion: 1, position: [0, 0], parameters: {}, id: 'n1' } as unknown as INode;

export const TOKEN = 'tok_abc_secret_token';

export interface Recorded {
	request: HttpRequest;
}

// scriptedHttp answers requests in order and records each one.
export function scriptedHttp(responses: Array<HttpResponse | Error>): {
	http: HttpFn;
	calls: HttpRequest[];
} {
	const calls: HttpRequest[] = [];
	let index = 0;
	const http: HttpFn = async (request) => {
		calls.push(request);
		const next = responses[index++];
		if (next === undefined) throw new Error(`unexpected request #${index}: ${request.url}`);
		if (next instanceof Error) throw next;
		return next;
	};
	return { http, calls };
}

export const tokenOk: HttpResponse = {
	statusCode: 200,
	body: { access_token: TOKEN, token_type: 'Bearer', expires_in: 3600 },
};

export function rpcOk(result: unknown): HttpResponse {
	return { statusCode: 200, body: { jsonrpc: '2.0', id: 1, result } };
}

export function rpcErr(code: number, message: string, statusCode = 400): HttpResponse {
	return { statusCode, body: { jsonrpc: '2.0', id: 1, error: { code, message } } };
}

export function task(state: string, extra: Record<string, unknown> = {}) {
	return { id: 'tsk_1', contextId: 'ctx_1', status: { state }, ...extra };
}

export function fakeClock() {
	let now = 0;
	const sleeps: number[] = [];
	return {
		deps: {
			now: () => now,
			sleep: async (ms: number) => {
				sleeps.push(ms);
				now += ms;
			},
		},
		sleeps,
	};
}
