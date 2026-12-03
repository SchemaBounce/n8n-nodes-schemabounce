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
import { getEnvironments, getRoutes, getWebhookRoutes } from './pipelineLocator';
import { exchangeToken, parseCredentials } from './transport/client';
import { sendRecords, setRouteStatus } from './transport/pipeline';
import { asNodeError } from './transport/errors';
import { getAgentTask, runAgent } from './transport/run';

const DEFAULT_TIMEOUT_SEC = 300;

export class SchemaBounce implements INodeType {
	description: INodeTypeDescription = {
		displayName: 'SchemaBounce',
		name: 'schemaBounce',
		icon: { light: 'file:schemabounce.svg', dark: 'file:schemabounce.svg' },
		group: ['transform'],
		version: [1, 2],
		defaultVersion: 2,
		subtitle: '={{$parameter["operation"] + ": " + $parameter["resource"]}}',
		description:
			'Send records into a SchemaBounce pipeline, pause or resume a route, and run a hosted agent',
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
				// Version 1 workflows were saved without a resource, which meant agent.
				displayName: 'Resource',
				name: 'resource',
				type: 'options',
				noDataExpression: true,
				displayOptions: { show: { '@version': [1] } },
				options: [
					{ name: 'Agent', value: 'agent' },
					{ name: 'Task', value: 'task' },
				],
				default: 'agent',
			},
			{
				// Data movement leads (dec-370): records and routes, then agents.
				displayName: 'Resource',
				name: 'resource',
				type: 'options',
				noDataExpression: true,
				displayOptions: { show: { '@version': [{ _cnd: { gte: 2 } }] } },
				options: [
					{ name: 'Record', value: 'record' },
					{ name: 'Pipeline Route', value: 'route' },
					{ name: 'Agent', value: 'agent' },
					{ name: 'Task', value: 'task' },
				],
				default: 'record',
			},
			{
				displayName: 'Operation',
				name: 'operation',
				type: 'options',
				noDataExpression: true,
				displayOptions: { show: { resource: ['record'] } },
				options: [
					{
						name: 'Send',
						value: 'send',
						description: 'Send the input items into a pipeline route that has a webhook source',
						action: 'Send records into a pipeline',
					},
				],
				default: 'send',
			},
			{
				displayName: 'Operation',
				name: 'operation',
				type: 'options',
				noDataExpression: true,
				displayOptions: { show: { resource: ['route'] } },
				options: [
					{
						name: 'Pause',
						value: 'pause',
						description: 'Stop a pipeline route from moving data',
						action: 'Pause a pipeline route',
					},
					{
						name: 'Resume',
						value: 'resume',
						description: 'Start a paused pipeline route again',
						action: 'Resume a pipeline route',
					},
				],
				default: 'pause',
			},
			{
				displayName: 'Route Name or ID',
				name: 'routeId',
				type: 'options',
				typeOptions: { loadOptionsMethod: 'getWebhookRoutes' },
				default: '',
				required: true,
				description:
					'A pipeline route whose source is an inbound webhook. Sends with the service account token, which needs the pipeline:write scope. Choose from the list, or specify an ID using an <a href="https://docs.n8n.io/code/expressions/">expression</a>.',
				displayOptions: { show: { resource: ['record'], operation: ['send'] } },
			},
			{
				displayName: 'Environment Name or ID',
				name: 'environmentId',
				type: 'options',
				typeOptions: { loadOptionsMethod: 'getEnvironments' },
				default: '',
				required: true,
				description:
					'The environment the route belongs to. Choose from the list, or specify an ID using an <a href="https://docs.n8n.io/code/expressions/">expression</a>.',
				displayOptions: { show: { resource: ['route'] } },
			},
			{
				displayName: 'Route Name or ID',
				name: 'routeId',
				type: 'options',
				typeOptions: { loadOptionsMethod: 'getRoutes', loadOptionsDependsOn: ['environmentId'] },
				default: '',
				required: true,
				description:
					'The pipeline route. Choose from the list, or specify an ID using an <a href="https://docs.n8n.io/code/expressions/">expression</a>.',
				displayOptions: { show: { resource: ['route'] } },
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
		loadOptions: { getEnvironments, getRoutes, getWebhookRoutes },
	};

	async execute(this: IExecuteFunctions): Promise<INodeExecutionData[][]> {
		const items = this.getInputData();
		const returnData: INodeExecutionData[] = [];
		const node = this.getNode();
		const creds = parseCredentials(node, await this.getCredentials('schemaBounceApi'));
		const deps = { http: httpFor(this), node, sleep, now: () => Date.now() };

		let token: string | undefined;
		const tokenFor = async () => (token ??= await exchangeToken(deps, creds));

		// Send records works on the whole input at once: every item is a record
		// in one batch, and the answer is one summary item.
		if (
			items.length > 0 &&
			(this.getNodeParameter('resource', 0) as string) === 'record' &&
			(this.getNodeParameter('operation', 0) as string) === 'send'
		) {
			try {
				const routeId = (this.getNodeParameter('routeId', 0, '') as string).trim();
				if (!routeId) {
					throw new NodeOperationError(node, 'Route is required');
				}
				const result = await sendRecords(deps, creds, await tokenFor(), {
					routeId,
					records: items.map((item) => item.json),
				});
				return [
					[
						{
							json: { ...result, routeId } as unknown as IDataObject,
							pairedItem: items.map((_, item) => ({ item })),
						},
					],
				];
			} catch (error) {
				const wrapped = asNodeError(node, error);
				if (this.continueOnFail()) {
					return [
						[{ json: { error: wrapped.message }, pairedItem: items.map((_, item) => ({ item })) }],
					];
				}
				throw wrapped;
			}
		}

		for (let i = 0; i < items.length; i++) {
			try {
				const resource = this.getNodeParameter('resource', i) as string;
				const operation = this.getNodeParameter('operation', i) as string;

				if (resource === 'route') {
					const environmentId = (this.getNodeParameter('environmentId', i, '') as string).trim();
					const routeId = (this.getNodeParameter('routeId', i, '') as string).trim();
					if (!environmentId) {
						throw new NodeOperationError(node, 'Environment is required', { itemIndex: i });
					}
					if (!routeId) {
						throw new NodeOperationError(node, 'Route is required', { itemIndex: i });
					}
					if (operation !== 'pause' && operation !== 'resume') {
						throw new NodeOperationError(node, `Unknown operation: ${resource} ${operation}`, {
							itemIndex: i,
						});
					}
					const result = await setRouteStatus(deps, creds, await tokenFor(), {
						environmentId,
						routeId,
						action: operation,
					});
					returnData.push({
						json: { ...result, environmentId } as unknown as IDataObject,
						pairedItem: { item: i },
					});
					continue;
				}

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
						externalId: `workflow/${this.getWorkflow().id ?? 'unsaved'}/execution/${this.getExecutionId()}`,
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
