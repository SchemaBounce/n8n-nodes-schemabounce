import type { IDataObject } from 'n8n-workflow';
import {
	cancelTask,
	exchangeToken,
	getTask,
	sendMessage,
	type ClientDeps,
	type SchemaBounceCredentials,
} from './client';
import { asNodeError, codeOf, failure, statusOf } from './errors';
import { TERMINAL_STATES, type A2AArtifact, type A2ATask } from './wire';

export interface RunDeps extends ClientDeps {
	sleep: (ms: number) => Promise<void>;
	now: () => number;
}

export interface RunAgentInput {
	agentId: string;
	text: string;
	contextId?: string;
	timeoutSec: number;
	externalId: string;
}

export interface UsageSummary {
	inputTokens: number;
	outputTokens: number;
	cacheReadTokens?: number;
	cacheWriteTokens?: number;
	provider?: string;
	model?: string;
	costUsd?: number;
	costStatus: 'reported' | 'estimated' | 'unpriced';
}

export interface AgentResult {
	reply: string;
	state: string;
	taskId: string;
	contextId: string;
	usage?: UsageSummary;
}

const POLL_START_MS = 1000;
const POLL_MAX_MS = 3000;
const MAX_CONSECUTIVE_POLL_FAILURES = 3;

// The agent's reply is its "response" artifacts. Every tool result arrives as
// its own "tool:<name>" artifact and is not part of the reply.
export function replyText(artifacts: A2AArtifact[] | undefined): string {
	return [...(artifacts ?? [])]
		.filter((artifact) => !artifact.name?.startsWith('tool:'))
		.sort((a, b) => a.index - b.index)
		.map((artifact) =>
			artifact.parts.flatMap((part) => (part.text?.text ? [part.text.text] : [])).join(''),
		)
		.filter((segment) => segment !== '')
		.join('\n\n')
		.trim();
}

function usageOf(task: A2ATask): UsageSummary | undefined {
	const usage = task.metadata?.usage;
	if (!usage) return undefined;
	const reconciled = usage.reconciliationState === 'reconciled';
	const costUsd = reconciled ? usage.reconciledCostUsd : usage.estimatedCostUsd;
	return {
		inputTokens: usage.inputTokens,
		outputTokens: usage.outputTokens,
		...(usage.cacheReadTokens !== undefined ? { cacheReadTokens: usage.cacheReadTokens } : {}),
		...(usage.cacheWriteTokens !== undefined ? { cacheWriteTokens: usage.cacheWriteTokens } : {}),
		...(usage.provider ? { provider: usage.provider } : {}),
		...(usage.modelId ? { model: usage.modelId } : {}),
		...(costUsd !== undefined && costUsd !== null ? { costUsd } : {}),
		costStatus: costUsd === undefined || costUsd === null ? 'unpriced' : reconciled ? 'reported' : 'estimated',
	};
}

function resultOf(task: A2ATask): AgentResult {
	const reply = replyText(task.artifacts) || task.status.message?.trim() || '';
	const usage = usageOf(task);
	return {
		reply,
		state: task.status.state,
		taskId: task.id,
		contextId: task.contextId,
		...(usage ? { usage } : {}),
	};
}

function taskDetails(task: A2ATask, state: string): IDataObject {
	return { state, taskId: task.id, contextId: task.contextId };
}

function taskDescription(task: A2ATask): string {
	return `Task ID: ${task.id}. Context ID: ${task.contextId}.`;
}

// A task that ended in failed, canceled or rejected. The ids ride in the
// error context so the node can show them.
function endedError(deps: ClientDeps, task: A2ATask) {
	const detail = task.status.message?.trim();
	return failure(
		deps.node,
		detail
			? `SchemaBounce agent task ended in ${task.status.state}: ${detail}`
			: `SchemaBounce agent task ended in ${task.status.state}`,
		'task_ended',
		taskDetails(task, task.status.state),
		taskDescription(task),
	);
}

function isTransient(error: unknown): boolean {
	if (codeOf(error) === 'transport_error') return true;
	const status = statusOf(error);
	return status !== undefined && (status >= 500 || status === 429);
}

// getAgentTask reads one task and returns its result, whatever its state.
export async function getAgentTask(
	deps: RunDeps,
	creds: SchemaBounceCredentials,
	agentId: string,
	taskId: string,
): Promise<AgentResult> {
	const token = await exchangeToken(deps, creds);
	return resultOf(await getTask(deps, creds, token, agentId, taskId));
}

// runAgent sends one message, polls tasks/get until the task is terminal, and
// returns the reply. On timeout it asks the server to cancel the task.
export async function runAgent(
	deps: RunDeps,
	creds: SchemaBounceCredentials,
	input: RunAgentInput,
): Promise<AgentResult> {
	const token = await exchangeToken(deps, creds);
	const started = deps.now();
	let task = await sendMessage(deps, creds, token, input.agentId, {
		text: input.text,
		contextId: input.contextId,
		externalId: input.externalId,
	});

	let interval = POLL_START_MS;
	let failures = 0;
	while (!TERMINAL_STATES.has(task.status.state)) {
		if (deps.now() - started >= input.timeoutSec * 1000) {
			let cancelNote = 'The task was cancelled.';
			try {
				await cancelTask(deps, creds, token, input.agentId, task.id);
			} catch {
				cancelNote = 'The cancel request failed, so the task may still be running.';
			}
			throw failure(
				deps.node,
				`The agent did not finish within ${input.timeoutSec} seconds. ${cancelNote}`,
				'task_timeout',
				taskDetails(task, 'TIMEOUT'),
				taskDescription(task),
			);
		}
		await deps.sleep(interval);
		interval = Math.min(interval + 500, POLL_MAX_MS);
		try {
			task = await getTask(deps, creds, token, input.agentId, task.id);
			failures = 0;
		} catch (error) {
			failures += 1;
			if (!isTransient(error) || failures >= MAX_CONSECUTIVE_POLL_FAILURES) {
				throw asNodeError(deps.node, error);
			}
		}
	}

	if (task.status.state !== 'TASK_STATE_COMPLETED') throw endedError(deps, task);
	return resultOf(task);
}
