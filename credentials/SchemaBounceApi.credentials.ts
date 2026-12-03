import type { ICredentialTestRequest, ICredentialType, INodeProperties } from 'n8n-workflow';

export class SchemaBounceApi implements ICredentialType {
	name = 'schemaBounceApi';

	displayName = 'SchemaBounce API';

	icon = {
		light: 'file:../nodes/SchemaBounce/schemabounce.svg',
		dark: 'file:../nodes/SchemaBounce/schemabounce.svg',
	} as const;

	documentationUrl = 'https://github.com/SchemaBounce/n8n-nodes-schemabounce#credentials';

	properties: INodeProperties[] = [
		{
			displayName: 'API URL',
			name: 'apiUrl',
			type: 'string',
			default: 'https://api.schemabounce.com',
			required: true,
			description:
				'Must use HTTPS. http://localhost and http://127.0.0.1 are accepted for local development.',
		},
		{
			displayName: 'Workspace ID',
			name: 'workspaceId',
			type: 'string',
			default: '',
			required: true,
			placeholder: 'ws_abc123',
		},
		{
			displayName: 'Client ID',
			name: 'clientId',
			type: 'string',
			default: '',
			required: true,
			description: 'The client ID of a workspace service account',
		},
		{
			displayName: 'Client Secret',
			name: 'clientSecret',
			type: 'string',
			typeOptions: { password: true },
			default: '',
			required: true,
			description: 'The client secret of the same service account',
		},
		{
			displayName: 'Ingest Key',
			name: 'ingestApiKey',
			type: 'string',
			typeOptions: { password: true },
			default: '',
			description:
				'Only for Send Records. A SchemaBounce pipeline ingest key for the route you send to (Pipeline keys in the console, or POST /pipeline/keys). The ingest endpoint does not accept the service account token. Leave empty if you only use the trigger, pause or resume, or agents.',
		},
	];

	// The test is the token exchange the node performs before every run.
	test: ICredentialTestRequest = {
		request: {
			baseURL: '={{$credentials.apiUrl}}',
			url: '/api/v1/oauth/token',
			method: 'POST',
			headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
			body: 'grant_type=client_credentials',
			auth: {
				username: '={{$credentials.clientId}}',
				password: '={{$credentials.clientSecret}}',
			},
		},
	};
}
