// Trades the one-time code of a Discord player for their display name. Nothing else is read or kept.
// Used by server.mjs (Node) and worker.mjs (Cloudflare). With PKCE (verifier) no secret is needed;
// if the host has one it is used too, and stays there.
export async function discordName({ id, secret, api }, text, clean) {
  if (!id) return { status: 404, body: {} };
  try {
    const sent = JSON.parse(text), code = String(sent.code || ''), verifier = String(sent.verifier || '');
    if (!code || (!secret && !verifier)) return { status: 400, body: {} };
    const at = api || 'https://discord.com/api', signal = AbortSignal.timeout(8000);
    const t = await fetch(at + '/oauth2/token', { method: 'POST', signal, headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ client_id: id, grant_type: 'authorization_code', code, ...(verifier && { code_verifier: verifier }), ...(secret && { client_secret: secret }) }) });
    if (!t.ok) return { status: 502, body: {}, why: 'discord refused the code: ' + t.status };
    const u = await (await fetch(at + '/users/@me', { signal, headers: { authorization: 'Bearer ' + (await t.json()).access_token } })).json();
    return { status: 200, body: { name: clean(u.global_name || u.username, 20) } };
  } catch (e) { return { status: 502, body: {}, why: 'discord name failed: ' + e.message }; }
}
