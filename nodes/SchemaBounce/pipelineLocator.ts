import type { ILoadOptionsFunctions, INodePropertyOptions } from 'n8n-workflow';
import { NodeOperationError } from 'n8n-workflow';
import { httpFor } from './http';
import { exchangeToken, parseCredentials } from './transport/client';
import { asNodeError } from './transport/errors';
import { listEnvironments, listRoutes } from './transport/pipeline';

// The environment and route pickers come from the API, so a person chooses
// instead of pasting ids.
async function session(context: ILoadOptionsFunctions) {
	const node = context.getNode();
	const creds = parseCredentials(node, await context.getCredentials('schemaBounceApi'));
	const deps = { http: httpFor(context), node };
	return { deps, creds, token: await exchangeToken(deps, creds) };
}

function currentEnvironment(context: ILoadOptionsFunctions): string {
	const value = context.getCurrentNodeParameter('environmentId');
	return typeof value === 'string' ? value.trim() : '';
}

export async function getEnvironments(
	this: ILoadOptionsFunctions,
): Promise<INodePropertyOptions[]> {
	try {
		const { deps, creds, token } = await session(this);
		return (await listEnvironments(deps, creds, token))
			.sort((a, b) => a.name.localeCompare(b.name))
			.map((env) => ({ name: env.name, value: env.id }));
	} catch (error) {
		throw asNodeError(this.getNode(), error);
	}
}

export async function getRoutes(this: ILoadOptionsFunctions): Promise<INodePropertyOptions[]> {
	try {
		const environmentId = currentEnvironment(this);
		if (!environmentId) {
			throw new NodeOperationError(this.getNode(), 'Choose an environment first');
		}
		const { deps, creds, token } = await session(this);
		return (await listRoutes(deps, creds, token, environmentId))
			.sort((a, b) => a.name.localeCompare(b.name))
			.map((route) => ({
				name: `${route.name} (${[route.sourceType, route.status].filter(Boolean).join(', ')})`,
				value: route.id,
			}));
	} catch (error) {
		throw asNodeError(this.getNode(), error);
	}
}

// Send Records only works on a route whose source is an inbound webhook, so
// the picker lists those across every environment.
export async function getWebhookRoutes(
	this: ILoadOptionsFunctions,
): Promise<INodePropertyOptions[]> {
	try {
		const { deps, creds, token } = await session(this);
		const options: INodePropertyOptions[] = [];
		for (const env of await listEnvironments(deps, creds, token)) {
			const routes = await listRoutes(deps, creds, token, env.id);
			for (const route of routes.filter((r) => r.sourceType === 'webhook')) {
				options.push({ name: `${route.name} (${env.name})`, value: route.id });
			}
		}
		return options.sort((a, b) => a.name.localeCompare(b.name));
	} catch (error) {
		throw asNodeError(this.getNode(), error);
	}
}
