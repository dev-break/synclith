import type { SynclithServer } from './core.js';
import { ProtocolError } from './errors.js';
import type { Authenticate } from './http.js';
import { Body, createProtocolHandler } from './http.js';
import type { Awaitable } from './store.js';

export interface FetchHandlerOptions<P, C> {
  /** Returns who sent a request. `context` is what you pass to the handler as second argument. */
  authenticate: (request: Request, context: C) => Awaitable<P | null | undefined>;
  /** Where the endpoints are mounted, for example `/api/synclith`. */
  basePath: string;
}

/**
 * Endpoints for everything that speaks `Request` and `Response`: Hono, Next.js, Bun, Deno.
 *
 * ```ts
 * const handler = createFetchHandler(sync, { basePath: '/api/synclith', authenticate });
 * app.all('/api/synclith/*', (c) => handler(c.req.raw));
 * ```
 */
export function createFetchHandler<P, C = unknown>(
  sync: SynclithServer<P>,
  options: FetchHandlerOptions<P, C>,
): (request: Request, context?: C) => Promise<Response> {
  const authenticate: Authenticate<P, [Request, C]> = ([request, context]) =>
    options.authenticate(request, context);
  const answer = createProtocolHandler(sync, { basePath: options.basePath, authenticate });

  return async (request, context) => {
    const { status, headers, body } = await answer(
      {
        method: request.method,
        path: new URL(request.url).pathname,
        header: (name) => request.headers.get(name),
        json: () => readJson(request),
      },
      [request, context as C],
    );
    return new Response(body, { status, headers });
  };
}

async function readJson(request: Request): Promise<unknown> {
  if (request.bodyUsed) {
    throw new ProtocolError('bad_request', 'The body has been read by somebody else.');
  }
  const body = new Body(request.headers.get('content-length'));
  const reader = request.body?.getReader();
  try {
    for (let part = await reader?.read(); part && !part.done; part = await reader?.read()) {
      body.add(part.value);
    }
  } catch (error) {
    // Nobody is interested in the rest. Failing to say so does not matter.
    reader?.cancel().catch(() => undefined);
    if (error instanceof ProtocolError) throw error;
    // Normal, like in the handler for Node.js. The answer to this is never sent.
    throw new ProtocolError('bad_request', 'The client has gone away.');
  }
  return body.parse();
}
