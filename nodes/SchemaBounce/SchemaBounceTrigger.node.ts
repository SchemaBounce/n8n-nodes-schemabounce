import type {
	IDataObject,
	IHookFunctions,
	INodeType,
	INodeTypeDescription,
	IWebhookFunctions,
	IWebhookResponseData,
} from 'n8n-workflow';
import { NodeConnectionTypes } from 'n8n-workflow';
import { httpFor } from './http';
import { getEnvironments, getRoutes } from './pipelineLocator';
import { exchangeToken, parseCredentials } from './transport/client';
import {
	normalizeDelivery,
	sinkExists,
	subscribeHook,
	unsubscribeHook,
	verifySignature,
} from './transport/pipeline';

const OPERATIONS = ['insert', 'update', 'delete'];

interface Stored {
	sinkId?: string;
	bindingId?: string;
	secret?: string;
	environmentId?: string;
	routeId?: string;
	hookUrl?: string;
}

async function session(context: IHookFunctions) {
	const node = context.getNode();
	const creds = parseCredentials(node, await context.getCredentials('schemaBounceApi'));
	const deps = { http: httpFor(context), node };
	return { deps, creds, token: await exchangeToken(deps, creds) };
}

// remove undoes a stored subscription. It never throws for a destination that
// is already gone, and it clears the stored ids and secret.
async function remove(context: IHookFunctions, stored: Stored): Promise<void> {
	if (stored.sinkId && stored.bindingId && stored.environmentId && stored.routeId) {
		const { deps, creds, token } = await session(context);
		await unsubscribeHook(deps, creds, token, {
			environmentId: stored.environmentId,
			routeId: stored.routeId,
			sinkId: stored.sinkId,
			bindingId: stored.bindingId,
		});
	}
	for (const key of Object.keys(stored)) delete (stored as Record<string, unknown>)[key];
}

export class SchemaBounceTrigger implements INodeType {
	description: INodeTypeDescription = {
		displayName: 'SchemaBounce Trigger',
		name: 'schemaBounceTrigger',
		icon: { light: 'file:schemabounce.svg', dark: 'file:schemabounce.svg' },
		group: ['trigger'],
		version: 1,
		subtitle: '={{"New database change"}}',
		description:
			'Start a workflow when rows are inserted, updated or deleted in a database that a SchemaBounce pipeline route captures',
		defaults: { name: 'SchemaBounce Trigger' },
		inputs: [],
		outputs: [NodeConnectionTypes.Main],
		credentials: [{ name: 'schemaBounceApi', required: true }],
		webhooks: [
			{
				name: 'default',
				httpMethod: 'POST',
				responseMode: 'onReceived',
				path: 'webhook',
			},
		],
		properties: [
			{
				displayName:
					'SchemaBounce delivers each change to this workflow as it happens. The n8n webhook URL must be reachable from the internet: a SchemaBounce destination refuses private addresses, so an n8n on a private network cannot receive. Turning the workflow on or off adds or removes the destination, and SchemaBounce takes about 40 seconds to apply it before the first delivery.',
				name: 'notice',
				type: 'notice',
				default: '',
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
			},
			{
				displayName: 'Route Name or ID',
				name: 'routeId',
				type: 'options',
				typeOptions: { loadOptionsMethod: 'getRoutes', loadOptionsDependsOn: ['environmentId'] },
				default: '',
				required: true,
				description:
					'The pipeline route to listen to. Choose from the list, or specify an ID using an <a href="https://docs.n8n.io/code/expressions/">expression</a>.',
			},
			{
				displayName: 'Changes',
				name: 'events',
				type: 'multiOptions',
				options: [
					{ name: 'Insert', value: 'insert' },
					{ name: 'Update', value: 'update' },
					{ name: 'Delete', value: 'delete' },
				],
				default: [],
				description: 'Which kinds of change start the workflow',
			},
		],
	};

	methods = {
		loadOptions: { getEnvironments, getRoutes },
	};

	webhookMethods = {
		default: {
			async checkExists(this: IHookFunctions): Promise<boolean> {
				const stored = this.getWorkflowStaticData('node') as Stored;
				if (
					!stored.sinkId ||
					!stored.environmentId ||
					stored.hookUrl !== this.getNodeWebhookUrl('default')
				) {
					return false;
				}
				const { deps, creds, token } = await session(this);
				return sinkExists(deps, creds, token, stored.environmentId, stored.sinkId);
			},

			async create(this: IHookFunctions): Promise<boolean> {
				const stored = this.getWorkflowStaticData('node') as Stored;
				// A leftover from another webhook URL (test and production differ) is
				// removed first, so no destination is left behind.
				await remove(this, stored).catch(() => undefined);

				const environmentId = (this.getNodeParameter('environmentId') as string).trim();
				const routeId = (this.getNodeParameter('routeId') as string).trim();
				const hookUrl = this.getNodeWebhookUrl('default') as string;
				const { deps, creds, token } = await session(this);
				const node = this.getNode();
				const name = `n8n-${this.getWorkflow().id ?? 'workflow'}-${String(node.id ?? '').slice(0, 8)}-${Date.now().toString(36)}`;
				const subscription = await subscribeHook(deps, creds, token, {
					environmentId,
					routeId,
					hookUrl,
					name,
				});
				Object.assign(stored, { ...subscription, environmentId, routeId, hookUrl });
				return true;
			},

			async delete(this: IHookFunctions): Promise<boolean> {
				await remove(this, this.getWorkflowStaticData('node') as Stored);
				return true;
			},
		},
	};

	async webhook(this: IWebhookFunctions): Promise<IWebhookResponseData> {
		const res = this.getResponseObject();
		const secret = (this.getWorkflowStaticData('node') as Stored).secret;
		const body = this.getBodyData();
		const raw = this.getRequestObject().rawBody;
		const rawText = raw ? Buffer.from(raw).toString('utf8') : JSON.stringify(body);
		const header = this.getHeaderData()['x-schemabounce-signature'];
		const signature = Array.isArray(header) ? header[0] : header;

		// A webhook URL is public. Only a delivery signed with this
		// destination's secret starts the workflow.
		if (!secret || !verifySignature(secret, signature, rawText, Date.now())) {
			res.status(401).send('invalid signature');
			return { noWebhookResponse: true };
		}

		const wanted = (this.getNodeParameter('events', OPERATIONS) as string[]).map((e) =>
			e.toLowerCase(),
		);
		const events = normalizeDelivery(body).filter((event) => {
			const kind = String(event.event_type ?? event.operation ?? '').toLowerCase();
			return !OPERATIONS.includes(kind) || wanted.includes(kind);
		});
		if (events.length === 0) {
			res.status(200).send('ignored');
			return { noWebhookResponse: true };
		}
		return { workflowData: [this.helpers.returnJsonArray(events as IDataObject[])] };
	}
}
