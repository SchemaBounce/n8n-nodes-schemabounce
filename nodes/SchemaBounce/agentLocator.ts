import type {
	ILoadOptionsFunctions,
	INodeListSearchResult,
	INodeProperties,
} from 'n8n-workflow';
import { NodeOperationError } from 'n8n-workflow';
import { exchangeToken, listAgents, parseCredentials } from './transport/client';
import { asNodeError, codeOf } from './transport/errors';
import { httpFor } from './http';

// The agent picker: a list of the workspace's agents, or a typed agent ID when
// the service account cannot list them.
export function agentLocator(operations: string[], resources: string[]): INodeProperties {
	return {
		displayName: 'Agent',
		name: 'agentId',
		type: 'resourceLocator',
		default: { mode: 'list', value: '' },
		required: true,
		description: 'The hosted SchemaBounce agent',
		modes: [
			{
				displayName: 'From List',
				name: 'list',
				type: 'list',
				typeOptions: { searchListMethod: 'searchAgents', searchable: true },
			},
			{
				displayName: 'By ID',
				name: 'id',
				type: 'string',
				placeholder: 'sales-pipeline-mgr',
			},
		],
		displayOptions: { show: { resource: resources, operation: operations } },
	};
}

export async function searchAgents(
	this: ILoadOptionsFunctions,
	filter?: string,
): Promise<INodeListSearchResult> {
	try {
		const node = this.getNode();
		const creds = parseCredentials(node, await this.getCredentials('schemaBounceApi'));
		const deps = { http: httpFor(this), node };
		const token = await exchangeToken(deps, creds);
		const needle = filter?.trim().toLowerCase();
		const agents = (await listAgents(deps, creds, token)).filter(
			(agent) =>
				!needle ||
				agent.name.toLowerCase().includes(needle) ||
				agent.agentId.toLowerCase().includes(needle),
		);
		return {
			results: agents
				.sort((a, b) => a.name.localeCompare(b.name))
				.map((agent) => ({ name: agent.name, value: agent.agentId })),
		};
	} catch (error) {
		const wrapped = asNodeError(this.getNode(), error);
		if (codeOf(wrapped) === 'http_error') {
			throw new NodeOperationError(
				this.getNode(),
				`${wrapped.message}. If the service account cannot list agents, choose By ID and type the agent ID.`,
			);
		}
		throw wrapped;
	}
}
