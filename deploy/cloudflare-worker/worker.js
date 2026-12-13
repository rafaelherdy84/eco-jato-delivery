/**
 * Cloudflare Worker — Proxy reverso para https://iavitrini.com.br/ecojato
 *
 * Encaminha exclusivamente as rotas /ecojato e /ecojato/* para o serviço no Railway,
 * sem afetar o restante do domínio iavitrini.com.br.
 *
 * Configure a variável de ambiente UPSTREAM_ORIGIN no Worker (ex.: https://eco-jato-production.up.railway.app)
 * ou substitua DEFAULT_UPSTREAM abaixo.
 */

const DEFAULT_UPSTREAM = 'https://eco-jato-web-production.up.railway.app';
const SUBPATH = '/ecojato';

export default {
  async fetch(request, env) {
    const incomingUrl = new URL(request.url);
    const upstreamBase = (env.UPSTREAM_ORIGIN || DEFAULT_UPSTREAM).replace(/\/+$/, '');

    // Garante que apenas /ecojato e /ecojato/* sejam encaminhados ao Railway
    if (
      incomingUrl.pathname !== SUBPATH &&
      !incomingUrl.pathname.startsWith(`${SUBPATH}/`)
    ) {
      return fetch(request);
    }

    const targetUrl = new URL(incomingUrl.pathname + incomingUrl.search, upstreamBase);

    const headers = new Headers(request.headers);
    headers.set('Host', targetUrl.host);
    headers.set('X-Forwarded-Host', incomingUrl.host);
    headers.set('X-Forwarded-Proto', incomingUrl.protocol.replace(':', ''));
    headers.set('X-Forwarded-Prefix', SUBPATH);

    const init = {
      method: request.method,
      headers,
      redirect: 'manual',
    };

    if (request.method !== 'GET' && request.method !== 'HEAD') {
      init.body = request.body;
    }

    const upstreamResponse = await fetch(targetUrl.toString(), init);

    // Reescreve eventual header Location para nunca expor o domínio interno do Railway
    const responseHeaders = new Headers(upstreamResponse.headers);
    const location = responseHeaders.get('Location');
    if (location && location.startsWith(upstreamBase)) {
      responseHeaders.set(
        'Location',
        location.replace(upstreamBase, incomingUrl.origin)
      );
    }

    return new Response(upstreamResponse.body, {
      status: upstreamResponse.status,
      statusText: upstreamResponse.statusText,
      headers: responseHeaders,
    });
  },
};
