import type {
	IDataObject,
	IExecuteFunctions,
	INodeExecutionData,
	INodeType,
	INodeTypeDescription,
} from 'n8n-workflow';
import { NodeConnectionTypes, NodeOperationError, sleep } from 'n8n-workflow';
import { agentLocator, searchAgents } from './agentLocator';
import { httpFor } from './http';
import { parseCredentials } from './transport/client';
import { asNodeError } from './transport/errors';
import { getAgentTask, runAgent } from './transport/run';

const DEFAULT_TIMEOUT_SEC = 300;

export class SchemaBounce implements INodeType {
	description: INodeTypeDescription = {
		displayName: 'SchemaBounce',
		name: 'schemaBounce',
		icon: { light: 'file:schemabounce.svg', dark: 'file:schemabounce.svg' },
		group: ['transform'],
		version: 1,
		subtitle: '={{$parameter["operation"] + ": " + $parameter["resource"]}}',
		description: 'Run a hosted SchemaBounce agent and read its reply',
		defaults: {
			name: 'SchemaBounce',
		},
		usableAsTool: true,
		inputs: [NodeConnectionTypes.Main],
		outputs: [NodeConnectionTypes.Main],
		credentials: [
			{
				name: 'schemaBounceApi',
				required: true,
			},
		],
		properties: [
			{
				displayName: 'Resource',
				name: 'resource',
				type: 'options',
				noDataExpression: true,
				options: [
					{ name: 'Agent', value: 'agent' },
					{ name: 'Task', value: 'task' },
				],
				default: 'agent',
			},
			{
				displayName: 'Operation',
				name: 'operation',
				type: 'options',
				noDataExpression: true,
				displayOptions: { show: { resource: ['agent'] } },
				options: [
					{
						name: 'Run',
						value: 'run',
						description: 'Send a message to an agent and wait for its reply',
						action: 'Run an agent',
					},
				],
				default: 'run',
			},
			{
				displayName: 'Operation',
				name: 'operation',
				type: 'options',
				noDataExpression: true,
				displayOptions: { show: { resource: ['task'] } },
				options: [
					{
						name: 'Get',
						value: 'get',
						description: 'Read the current state and reply of a task',
						action: 'Get a task',
					},
				],
				default: 'get',
			},
			agentLocator(['run'], ['agent']),
			agentLocator(['get'], ['task']),
			{
				displayName: 'Message',
				name: 'message',
				type: 'string',
				typeOptions: { rows: 4 },
				default: '',
				required: true,
				description: 'The message to send to the agent',
				displayOptions: { show: { resource: ['agent'], operation: ['run'] } },
			},
			{
				displayName: 'Options',
				name: 'options',
				type: 'collection',
				placeholder: 'Add Option',
				default: {},
				displayOptions: { show: { resource: ['agent'], operation: ['run'] } },
				options: [
					{
						displayName: 'Context ID',
						name: 'contextId',
						type: 'string',
						default: '',
						description:
							'Continue an earlier conversation. Use the Context ID from a previous run. Leave empty to start a new one.',
					},
					{
						displayName: 'Timeout (Seconds)',
						name: 'timeoutSec',
						type: 'number',
						typeOptions: { minValue: 10, maxValue: 7200 },
						default: DEFAULT_TIMEOUT_SEC,
						description:
							'How long to wait for the agent to finish. The task is cancelled when the time runs out.',
					},
				],
			},
			{
				displayName: 'Task ID',
				name: 'taskId',
				type: 'string',
				default: '',
				required: true,
				description: 'The task ID returned by a run',
				displayOptions: { show: { resource: ['task'], operation: ['get'] } },
			},
		],
	};

	methods = {
		listSearch: { searchAgents },
	};

	async execute(this: IExecuteFunctions): Promise<INodeExecutionData[][]> {
		const items = this.getInputData();
		const returnData: INodeExecutionData[] = [];
		const node = this.getNode();
		const creds = parseCredentials(node, await this.getCredentials('schemaBounceApi'));
		const deps = { http: httpFor(this), node, sleep, now: () => Date.now() };

		for (let i = 0; i < items.length; i++) {
			try {
				const resource = this.getNodeParameter('resource', i) as string;
				const operation = this.getNodeParameter('operation', i) as string;
				const agentId = (
					this.getNodeParameter('agentId', i, '', { extractValue: true }) as string
				).trim();
				if (!agentId) {
					throw new NodeOperationError(this.getNode(), 'Agent is required', { itemIndex: i });
				}

				let output: IDataObject;
				if (resource === 'agent' && operation === 'run') {
					const text = (this.getNodeParameter('message', i) as string).trim();
					if (!text) {
						throw new NodeOperationError(this.getNode(), 'Message is required', { itemIndex: i });
					}
					const options = this.getNodeParameter('options', i, {}) as {
						contextId?: string;
						timeoutSec?: number;
					};
					const result = await runAgent(deps, creds, {
						agentId,
						text,
						contextId: options.contextId?.trim() || undefined,
						timeoutSec: options.timeoutSec ?? DEFAULT_TIMEOUT_SEC,
						externalId: `n8n:workflow/${this.getWorkflow().id ?? 'unsaved'}/execution/${this.getExecutionId()}`,
					});
					output = result as unknown as IDataObject;
				} else if (resource === 'task' && operation === 'get') {
					const taskId = (this.getNodeParameter('taskId', i) as string).trim();
					if (!taskId) {
						throw new NodeOperationError(this.getNode(), 'Task ID is required', { itemIndex: i });
					}
					output = (await getAgentTask(deps, creds, agentId, taskId)) as unknown as IDataObject;
				} else {
					throw new NodeOperationError(
						this.getNode(),
						`Unknown operation: ${resource} ${operation}`,
						{ itemIndex: i },
					);
				}

				returnData.push({ json: output, pairedItem: { item: i } });
			} catch (error) {
				const wrapped = asNodeError(node, error);
				wrapped.context.itemIndex = i;
				if (this.continueOnFail()) {
					returnData.push({
						json: { error: wrapped.message, ...errorFields(wrapped) },
						pairedItem: { item: i },
					});
					continue;
				}
				throw wrapped;
			}
		}
		return [returnData];
	}
}

function errorFields(error: NodeOperationError): IDataObject {
	const { state, taskId, contextId } = error.context;
	return state === undefined ? {} : { state, taskId, contextId };
}
