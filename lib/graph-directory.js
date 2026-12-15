import crypto from 'node:crypto';

const graphBase = 'https://graph.microsoft.com/v1.0';

function agentKey(user) {
  const base = String(user.displayName || user.userPrincipalName || 'user')
    .toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 32) || 'user';
  return `${base}-${crypto.createHash('sha1').update(String(user.id)).digest('hex').slice(0, 8)}`;
}

async function accessToken(tenantId) {
  const clientId = process.env.CLIENT_ID;
  const clientSecret = process.env.CLIENT_SECRET || process.env.GRAPH_CLIENT_SECRET;
  if (!clientId || !clientSecret) throw new Error('missing_graph_credentials');
  const body = new URLSearchParams({ client_id: clientId, client_secret: clientSecret, scope: 'https://graph.microsoft.com/.default', grant_type: 'client_credentials' });
  const response = await fetch(`https://login.microsoftonline.com/${tenantId}/oauth2/v2.0/token`, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body });
  if (!response.ok) throw new Error(`graph_token_${response.status}`);
  return (await response.json()).access_token;
}

async function listUsers(tenantId) {
  let url = `${graphBase}/users?$select=id,displayName,mail,userPrincipalName,accountEnabled&$filter=accountEnabled eq true&$top=999`;
  const token = await accessToken(tenantId);
  const users = [];
  while (url) {
    const response = await fetch(url, { headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' } });
    if (!response.ok) throw new Error(`graph_users_${response.status}`);
    const data = await response.json();
    users.push(...(data.value || []));
    url = data['@odata.nextLink'] || '';
  }
  return users;
}

export async function syncOrganizationUsers(db, workspaceId, tenantId) {
  const users = await listUsers(tenantId);
  let imported = 0;
  for (const user of users) {
    if (!user.id || !user.displayName) continue;
    const member = await db.from('workspace_members').insert({
      workspace_id: workspaceId,
      aad_object_id: user.id,
      email: user.mail || user.userPrincipalName || null,
      display_name: user.displayName,
      role: 'member',
    }, { onConflict: 'workspace_id,aad_object_id', ignoreDuplicates: true });
    if (member.error) throw member.error;
    const memberUpdate = await db.from('workspace_members').update({
      email: user.mail || user.userPrincipalName || null,
      display_name: user.displayName,
    }).eq('workspace_id', workspaceId).eq('aad_object_id', user.id);
    if (memberUpdate.error) throw memberUpdate.error;
    const agent = await db.from('agents').upsert({
      workspace_id: workspaceId,
      agent_key: agentKey(user),
      display_name: user.displayName,
      aad_object_id: user.id,
      status: 'offline',
      is_active: true,
    }, { onConflict: 'workspace_id,aad_object_id' });
    if (agent.error) throw agent.error;
    imported += 1;
  }
  return { imported, total: users.length };
}
