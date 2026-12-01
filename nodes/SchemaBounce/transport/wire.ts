// Wire types for the SchemaBounce A2A endpoint. Field names and casing are
// taken from core-api docs/A2A_PROTOCOL_SPECIFICATION.md and
// schemabounce-api/internal/a2a/types.go (all camelCase).

export type TaskState =
	| 'TASK_STATE_SUBMITTED'
	| 'TASK_STATE_WORKING'
	| 'TASK_STATE_INPUT_REQUIRED'
	| 'TASK_STATE_AUTH_REQUIRED'
	| 'TASK_STATE_COMPLETED'
	| 'TASK_STATE_FAILED'
	| 'TASK_STATE_CANCELED'
	| 'TASK_STATE_REJECTED';

export interface A2APart {
	text?: { text: string };
}

export interface A2AArtifact {
	name?: string;
	parts: A2APart[];
	index: number;
}

export interface A2ATaskUsage {
	inputTokens: number;
	outputTokens: number;
	cacheReadTokens?: number;
	cacheWriteTokens?: number;
	provider?: string;
	modelId?: string;
	estimatedCostUsd?: number;
	reconciledCostUsd?: number;
	reconciliationState?: string;
}

export interface A2ATask {
	id: string;
	contextId: string;
	status: { state: TaskState; message?: string };
	artifacts?: A2AArtifact[];
	metadata?: Record<string, unknown> & { usage?: A2ATaskUsage };
}

export interface JsonRpcResponse<T> {
	jsonrpc: '2.0';
	id: string | number | null;
	result?: T;
	error?: { code: number; message: string; data?: unknown };
}

export const TERMINAL_STATES: ReadonlySet<TaskState> = new Set<TaskState>([
	'TASK_STATE_COMPLETED',
	'TASK_STATE_FAILED',
	'TASK_STATE_CANCELED',
	'TASK_STATE_REJECTED',
]);

// -32010: another send on the same contextId is still running (HTTP 409).
export const A2A_ERROR_CODE_CONTEXT_BUSY = -32010;
// -32011: the server could not coordinate the conversation turn (HTTP 503).
export const A2A_ERROR_CODE_CONVERSATION_UNAVAILABLE = -32011;
