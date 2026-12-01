import type { IDataObject, INode } from 'n8n-workflow';
import { NodeOperationError } from 'n8n-workflow';

// Every failure is a NodeOperationError, so n8n shows it as a node error. The
// machine-readable parts (code, HTTP status, task ids) travel in `context`.
export function failure(
	node: INode,
	message: string,
	code: string,
	details: IDataObject = {},
	description?: string,
): NodeOperationError {
	const error = new NodeOperationError(node, message, description ? { description } : undefined);
	Object.assign(error.context, details, { code });
	return error;
}

export function codeOf(error: unknown): string | undefined {
	if (!(error instanceof NodeOperationError)) return undefined;
	const code = error.context.code;
	return typeof code === 'string' ? code : undefined;
}

export function statusOf(error: unknown): number | undefined {
	if (!(error instanceof NodeOperationError)) return undefined;
	const status = error.context.status;
	return typeof status === 'number' ? status : undefined;
}

// asNodeError returns an error unchanged when it is already a node error and
// wraps anything else, so a caught value is never rethrown raw.
export function asNodeError(node: INode, error: unknown): NodeOperationError {
	if (error instanceof NodeOperationError) return error;
	return failure(
		node,
		error instanceof Error ? error.message : 'SchemaBounce request failed',
		'unexpected_error',
	);
}
