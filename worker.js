import { onRequestPost, onRequestGet } from './functions/api/join.js';

export default {
  fetch(request, env) {
    const { pathname } = new URL(request.url);
    if (pathname === '/api/join' || pathname === '/api/join/') {
      if (request.method === 'POST') return onRequestPost({ request, env });
      if (request.method === 'GET' || request.method === 'HEAD') return onRequestGet({ request });
      return new Response(JSON.stringify({ error: 'Method not allowed' }), {
        status: 405,
        headers: {
          'Content-Type': 'application/json; charset=utf-8',
          'Cache-Control': 'no-store',
          'Allow': 'GET, HEAD, POST',
          'X-Robots-Tag': 'noindex, nofollow'
        }
      });
    }
    return env.ASSETS.fetch(request);
  }
};
