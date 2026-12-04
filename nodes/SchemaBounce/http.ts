import type {
	IExecuteFunctions,
	IHookFunctions,
	IHttpRequestMethods,
	ILoadOptionsFunctions,
} from 'n8n-workflow';
import type { HttpFn } from './transport/client';
import { failure } from './transport/errors';

// httpFor adapts n8n's request helper to the client's HttpFn. A transport
// failure is rewrapped as a plain message so no request detail (headers,
// credentials) can travel with the error.
export function httpFor(context: IExecuteFunctions | ILoadOptionsFunctions | IHookFunctions): HttpFn {
	return async (request) => {
		try {
			const response = await context.helpers.httpRequest({
				method: request.method as IHttpRequestMethods,
				url: request.url,
				headers: request.headers,
				body: request.body,
				auth: request.auth,
				timeout: request.timeoutMs,
				json: typeof request.body !== 'string',
				returnFullResponse: true,
				ignoreHttpStatusErrors: true,
			});
			return { statusCode: response.statusCode, body: response.body };
		} catch (error) {
			const reason = error instanceof Error ? error.message : 'unknown error';
			throw failure(context.getNode(), `Could not reach SchemaBounce: ${reason}`, 'transport_error');
		}
	};
}
