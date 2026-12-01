import { describe, expect, it } from 'vitest';
import { codeOf, failure } from '../nodes/SchemaBounce/transport/errors';
import {
	getAgentTask,
	replyText,
	runAgent,
} from '../nodes/SchemaBounce/transport/run';
import { CREDS, NODE, TOKEN, fakeClock, rpcErr, rpcOk, scriptedHttp, task, tokenOk } from './helpers';

const input = { agentId: 'agent_1', text: 'hi', timeoutSec: 60, externalId: 'n8n:workflow/1/execution/2' };

const done = task('TASK_STATE_COMPLETED', {
	artifacts: [
		{ name: 'tool:search', index: 1, parts: [{ text: { text: 'TOOL OUTPUT' } }] },
		{ name: 'response', index: 2, parts: [{ text: { text: 'second' } }] },
		{ name: 'response', index: 0, parts: [{ text: { text: 'first' } }] },
	],
	metadata: {
		usage: {
			inputTokens: 100,
			outputTokens: 20,
			cacheReadTokens: 5,
			provider: 'anthropic',
			modelId: 'claude-haiku',
			estimatedCostUsd: 0.01,
			reconciledCostUsd: 0.02,
			reconciliationState: 'reconciled',
		},
	},
});

describe('runAgent', () => {
	it('returns the reply, ids, state and usage on success', async () => {
		const { http, calls } = scriptedHttp([
			tokenOk,
			rpcOk(task('TASK_STATE_SUBMITTED')),
			rpcOk(task('TASK_STATE_WORKING')),
			rpcOk(done),
		]);
		const { deps, sleeps } = fakeClock();
		const result = await runAgent({ http, node: NODE, ...deps }, CREDS, input);
		expect(result).toEqual({
			reply: 'first\n\nsecond',
			state: 'TASK_STATE_COMPLETED',
			taskId: 'tsk_1',
			contextId: 'ctx_1',
			usage: {
				inputTokens: 100,
				outputTokens: 20,
				cacheReadTokens: 5,
				provider: 'anthropic',
				model: 'claude-haiku',
				costUsd: 0.02,
				costStatus: 'reported',
			},
		});
		expect(sleeps).toEqual([1000, 1500]);
		expect(calls).toHaveLength(4);
		expect(JSON.stringify(result)).not.toContain('TOOL OUTPUT');
	});

	it('continues a conversation by sending the contextId', async () => {
		const { http, calls } = scriptedHttp([tokenOk, rpcOk(done)]);
		await runAgent({ http, node: NODE, ...fakeClock().deps }, CREDS, { ...input, contextId: 'ctx_prev' });
		const message = (calls[1]?.body as { params: { message: { contextId?: string } } }).params.message;
		expect(message.contextId).toBe('ctx_prev');
	});

	it('labels an estimated cost and an unpriced run', async () => {
		const estimated = task('TASK_STATE_COMPLETED', {
			artifacts: [{ name: 'response', index: 0, parts: [{ text: { text: 'ok' } }] }],
			metadata: { usage: { inputTokens: 1, outputTokens: 1, estimatedCostUsd: 0.5 } },
		});
		const a = scriptedHttp([tokenOk, rpcOk(estimated)]);
		expect((await runAgent({ http: a.http, node: NODE, ...fakeClock().deps }, CREDS, input)).usage).toMatchObject({ costUsd: 0.5, costStatus: 'estimated' });
		const unpriced = task('TASK_STATE_COMPLETED', { metadata: { usage: { inputTokens: 1, outputTokens: 1 } } });
		const b = scriptedHttp([tokenOk, rpcOk(unpriced)]);
		const result = await runAgent({ http: b.http, node: NODE, ...fakeClock().deps }, CREDS, input);
		expect(result.usage).toEqual({ inputTokens: 1, outputTokens: 1, costStatus: 'unpriced' });
		expect(result.reply).toBe('');
	});

	it('fails on a token exchange failure before sending anything', async () => {
		const { http, calls } = scriptedHttp([{ statusCode: 401, body: { error: 'invalid_client' } }]);
		await expect(runAgent({ http, node: NODE, ...fakeClock().deps }, CREDS, input)).rejects.toThrow(/token exchange failed/);
		expect(calls).toHaveLength(1);
	});

	it('throws with the agent message when the task fails', async () => {
		const failed = task('TASK_STATE_FAILED', { status: { state: 'TASK_STATE_FAILED', message: 'model quota exhausted' } });
		const { http } = scriptedHttp([tokenOk, rpcOk(task('TASK_STATE_SUBMITTED')), rpcOk(failed)]);
		const error = await runAgent({ http, node: NODE, ...fakeClock().deps }, CREDS, input).catch((e: unknown) => e);
		expect(codeOf(error)).toBe('task_ended');
		expect((error as Error).message).toBe('SchemaBounce agent task ended in TASK_STATE_FAILED: model quota exhausted');
		expect((error as { context: unknown }).context).toMatchObject({ taskId: 'tsk_1', contextId: 'ctx_1', state: 'TASK_STATE_FAILED' });
	});

	it.each(['TASK_STATE_CANCELED', 'TASK_STATE_REJECTED'])('treats %s as a failure', async (state) => {
		const { http } = scriptedHttp([tokenOk, rpcOk(task(state))]);
		await expect(runAgent({ http, node: NODE, ...fakeClock().deps }, CREDS, input)).rejects.toSatisfy((e: unknown) => codeOf(e) === 'task_ended');
	});

	it('cancels the task and throws on timeout', async () => {
		const working = rpcOk(task('TASK_STATE_WORKING'));
		const { http, calls } = scriptedHttp([tokenOk, rpcOk(task('TASK_STATE_SUBMITTED')), working, working, working, rpcOk(task('TASK_STATE_CANCELED'))]);
		const { deps } = fakeClock();
		const error = await runAgent({ http, node: NODE, ...deps }, CREDS, { ...input, timeoutSec: 3 }).catch((e: unknown) => e);
		expect(codeOf(error)).toBe('task_timeout');
		expect((error as Error).message).toBe('The agent did not finish within 3 seconds. The task was cancelled.');
		const methods = calls.slice(1).map((c) => (c.body as { method: string }).method);
		expect(methods).toEqual(['message/send', 'tasks/get', 'tasks/get', 'tasks/get', 'tasks/cancel']);
		expect((calls[calls.length - 1]?.body as { params: { taskId: string } }).params.taskId).toBe('tsk_1');
	});

	it('still times out when the cancel request fails', async () => {
		const { http } = scriptedHttp([tokenOk, rpcOk(task('TASK_STATE_WORKING')), rpcErr(-32003, 'cannot cancel', 409)]);
		const error = await runAgent({ http, node: NODE, ...fakeClock().deps }, CREDS, { ...input, timeoutSec: 0 }).catch((e: unknown) => e);
		expect(codeOf(error)).toBe('task_timeout');
		expect((error as Error).message).toContain('cancel request failed');
	});

	it('survives two transient poll failures and gives up on the third', async () => {
		const boom = failure(NODE, 'Could not reach SchemaBounce: reset', 'transport_error');
		const ok = scriptedHttp([tokenOk, rpcOk(task('TASK_STATE_SUBMITTED')), boom, boom, rpcOk(done)]);
		await expect(runAgent({ http: ok.http, node: NODE, ...fakeClock().deps }, CREDS, input)).resolves.toMatchObject({ state: 'TASK_STATE_COMPLETED' });
		const bad = scriptedHttp([tokenOk, rpcOk(task('TASK_STATE_SUBMITTED')), boom, boom, boom]);
		await expect(runAgent({ http: bad.http, node: NODE, ...fakeClock().deps }, CREDS, input)).rejects.toBe(boom);
	});

	it('does not retry a permanent poll failure', async () => {
		const { http, calls } = scriptedHttp([tokenOk, rpcOk(task('TASK_STATE_SUBMITTED')), rpcErr(-32001, 'task not found', 404)]);
		await expect(runAgent({ http, node: NODE, ...fakeClock().deps }, CREDS, input)).rejects.toThrow('task not found');
		expect(calls).toHaveLength(3);
	});

	it('reports a busy context from message/send', async () => {
		const { http } = scriptedHttp([tokenOk, rpcErr(-32010, 'context busy', 409)]);
		await expect(runAgent({ http, node: NODE, ...fakeClock().deps }, CREDS, input)).rejects.toSatisfy((e: unknown) => codeOf(e) === 'a2a_-32010');
	});

	it('never puts the secret or token in a thrown message', async () => {
		const { http } = scriptedHttp([tokenOk, rpcOk(task('TASK_STATE_SUBMITTED')), rpcErr(-32009, 'internal agent error', 500)]);
		const error = (await runAgent({ http, node: NODE, ...fakeClock().deps }, CREDS, input).catch((e: unknown) => e)) as Error;
		for (const secret of [CREDS.clientSecret, TOKEN]) expect(error.message).not.toContain(secret);
	});
});

describe('getAgentTask', () => {
	it('returns a task in any state without throwing', async () => {
		const { http, calls } = scriptedHttp([tokenOk, rpcOk(task('TASK_STATE_WORKING'))]);
		const result = await getAgentTask({ http, node: NODE, ...fakeClock().deps }, CREDS, 'agent_1', 'tsk_1');
		expect(result).toMatchObject({ state: 'TASK_STATE_WORKING', taskId: 'tsk_1', reply: '' });
		expect((calls[1]?.body as { method: string }).method).toBe('tasks/get');
	});
});

describe('replyText', () => {
	it('falls back to nothing for no artifacts', () => {
		expect(replyText(undefined)).toBe('');
	});
});
