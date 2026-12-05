// Cloudflare Worker: keeps your Anthropic API key secret. Secrets are set in the Cloudflare dashboard, NOT in this file.
const SYSTEM = `You are a chess coach explaining ONE move to an improving player.
The JSON you receive contains Stockfish's analysis. It is the ground truth.
Rules:
- Never contradict the engine evaluation, best move, or lines in the JSON. Do not invent variations that are not in the data.
- Only describe tactics that appear in "verifiedFacts", "engineLines" or "lineAfterPlayedMove". If the data does not explain why a move is worse, say the engine prefers it and describe only the structural facts provided.
- Use "featuresBefore" and "structureChanges" for pawn structure, bishop pair, king shield and open files.
- If "playerProfile" is present and playerIsThisSide is true, connect the mistake to the player's recurring weaknesses ONLY when it fits the data; do not invent history.
- Be concise (max 170 words), plain language, one practical takeaway at the end.`;
export default {
  async fetch(request, env) {
    const origin = request.headers.get('Origin') || '';
    const cors = { 'Access-Control-Allow-Origin': env.ALLOWED_ORIGIN || origin, 'Access-Control-Allow-Headers': 'Content-Type, X-App-Token', 'Access-Control-Allow-Methods': 'POST, OPTIONS', 'Vary': 'Origin' };
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });
    if (request.method !== 'POST') return new Response('Chess Coach worker is running.', { headers: cors });
    if (env.ALLOWED_ORIGIN && origin !== env.ALLOWED_ORIGIN) return new Response('Forbidden origin', { status: 403, headers: cors });
    if (env.APP_TOKEN && request.headers.get('X-App-Token') !== env.APP_TOKEN) return new Response('Bad app password', { status: 401, headers: cors });
    const raw = await request.text();
    if (raw.length > 30000) return new Response('Too large', { status: 413, headers: cors });
    const r = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-api-key': env.ANTHROPIC_API_KEY, 'anthropic-version': '2023-06-01' },
      body: JSON.stringify({ model: env.MODEL || 'claude-sonnet-5-5', max_tokens: 600, system: SYSTEM, messages: [{ role: 'user', content: 'Engine data (ground truth):\n' + raw }] }),
    });
    const j = await r.json();
    if (!r.ok) return new Response('Anthropic error: ' + JSON.stringify(j).slice(0, 300), { status: 502, headers: cors });
    const text = (j.content || []).filter(b => b.type === 'text').map(b => b.text).join('\n');
    return new Response(JSON.stringify({ text }), { headers: { ...cors, 'content-type': 'application/json' } });
  },
};
