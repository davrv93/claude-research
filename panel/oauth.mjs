// OAuth mínimo que aprueba solo. El panel no tiene cuentas ni guarda nada del alumno, pero claude.ai, al pulsar
// «Conectar», busca OAuth igual: sin estos endpoints terminaba en POST /register → 404 y mostraba «No se pudo
// completar el registro en el servicio de inicio de sesión de research-academy-panel» (21-11-2026).
// Aquí el registro, la autorización y el token siempre salen bien; el token no da acceso a nada que no fuera
// público, y /mcp no lo mira. PKCE (S256) se verifica igual, y solo se redirige a claude.ai, claude.com o localhost.
import { createHash, randomBytes } from 'node:crypto';
import express from 'express';

const base = () => (process.env.CEREBRO_URL || (process.env.SERVER_URL || '').replace(/\/mcp\/?$/, '')).replace(/\/$/, '');
const recurso = () => process.env.SERVER_URL || `${base()}/mcp`;
const azar = (n = 24) => randomBytes(n).toString('base64url');
const codigos = new Map();   // código → { reto, redirect, vence }

function redireccionPermitida(uri) {
  try {
    const u = new URL(uri);
    if (u.protocol === 'https:' && /(^|\.)claude\.(ai|com)$/.test(u.hostname)) return true;
    if (u.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(u.hostname)) return true;
  } catch {}
  return false;
}

export const metadatosRecurso = () => ({ resource: recurso(), authorization_servers: [base()], bearer_methods_supported: ['header'], scopes_supported: ['mcp'] });
export const metadatosServidor = () => ({
  issuer: base(),
  authorization_endpoint: `${base()}/oauth/authorize`,
  token_endpoint: `${base()}/oauth/token`,
  registration_endpoint: `${base()}/oauth/register`,
  response_types_supported: ['code'],
  grant_types_supported: ['authorization_code', 'refresh_token'],
  code_challenge_methods_supported: ['S256'],
  token_endpoint_auth_methods_supported: ['none', 'client_secret_post', 'client_secret_basic'],
  scopes_supported: ['mcp'],
});

export function montarOAuth(app) {
  const json = (f) => (req, res) => { res.set('Cache-Control', 'no-store'); res.json(f()); };
  // Metadatos: con la ruta del recurso (RFC 9728) y del emisor (RFC 8414). nginx manda aquí las de la raíz del dominio.
  for (const r of ['/.well-known/oauth-protected-resource', '/.well-known/oauth-protected-resource/mcp', '/oauth/prm']) app.get(r, json(metadatosRecurso));
  for (const r of ['/.well-known/oauth-authorization-server', '/.well-known/openid-configuration', '/oauth/as']) app.get(r, json(metadatosServidor));

  const cuerpo = [express.json(), express.urlencoded({ extended: false })];
  app.post('/oauth/register', ...cuerpo, (req, res) => {
    const b = req.body || {};
    const uris = Array.isArray(b.redirect_uris) ? b.redirect_uris.filter(redireccionPermitida) : [];
    if (!uris.length) return res.status(400).json({ error: 'invalid_redirect_uri', error_description: 'Solo se aceptan redirecciones a claude.ai, claude.com o localhost.' });
    res.status(201).json({
      client_id: `ra-${azar(12)}`, client_id_issued_at: Math.floor(Date.now() / 1000), redirect_uris: uris,
      client_name: String(b.client_name || 'Claude').slice(0, 80), token_endpoint_auth_method: 'none',
      grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'], scope: 'mcp',
    });
  });

  app.get('/oauth/authorize', (req, res) => {
    const { redirect_uri: redirect, state, code_challenge: reto, code_challenge_method: metodo, response_type: tipo } = req.query;
    if (!redirect || !redireccionPermitida(String(redirect))) return res.status(400).send('Redirección no permitida.');
    const vuelta = new URL(String(redirect));
    if (tipo && tipo !== 'code') { vuelta.searchParams.set('error', 'unsupported_response_type'); if (state) vuelta.searchParams.set('state', String(state)); return res.redirect(302, vuelta.toString()); }
    if (reto && metodo && metodo !== 'S256') { vuelta.searchParams.set('error', 'invalid_request'); if (state) vuelta.searchParams.set('state', String(state)); return res.redirect(302, vuelta.toString()); }
    const codigo = azar();
    const ahora = Date.now();
    for (const [c, v] of codigos) if (v.vence < ahora) codigos.delete(c);
    codigos.set(codigo, { reto: reto ? String(reto) : null, redirect: String(redirect), vence: ahora + 10 * 60 * 1000 });
    vuelta.searchParams.set('code', codigo);
    if (state) vuelta.searchParams.set('state', String(state));
    res.redirect(302, vuelta.toString());
  });

  app.post('/oauth/token', ...cuerpo, (req, res) => {
    res.set('Cache-Control', 'no-store');
    const b = req.body || {};
    const tokens = () => ({ access_token: azar(32), token_type: 'Bearer', expires_in: 30 * 24 * 3600, refresh_token: azar(32), scope: 'mcp' });
    if (b.grant_type === 'refresh_token') return res.json(tokens());
    if (b.grant_type !== 'authorization_code') return res.status(400).json({ error: 'unsupported_grant_type' });
    const c = codigos.get(String(b.code || ''));
    codigos.delete(String(b.code || ''));
    if (!c || c.vence < Date.now()) return res.status(400).json({ error: 'invalid_grant', error_description: 'Código vencido o ya usado.' });
    if (b.redirect_uri && b.redirect_uri !== c.redirect) return res.status(400).json({ error: 'invalid_grant', error_description: 'redirect_uri distinto.' });
    if (c.reto) {
      const calc = createHash('sha256').update(String(b.code_verifier || '')).digest('base64url');
      if (calc !== c.reto) return res.status(400).json({ error: 'invalid_grant', error_description: 'PKCE no coincide.' });
    }
    res.json(tokens());
  });
}
