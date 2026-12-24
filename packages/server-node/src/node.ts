import type { IncomingMessage, ServerResponse } from 'node:http';
import type { SynclithServer } from './core.js';
import { ProtocolError } from './errors.js';
import type { ProtocolHandlerOptions } from './http.js';
import { Body, createProtocolHandler, parseJson, pathBelow } from './http.js';

export type NodeHandlerOptions<
  P,
  R extends IncomingMessage = IncomingMessage,
> = ProtocolHandlerOptions<P, R>;

export type NodeHandler<R extends IncomingMessage = IncomingMessage> = (
  request: R,
  response: ServerResponse,
  next?: (error?: unknown) => void,
) => void;

/**
 * Endpoints for `node:http` and everything built on it: Express, NestJS, Connect, Fastify.
 *
 * ```ts
 * app.use('/api/synclith', createNodeHandler(sync, { authenticate }));
 * ```
 */
export function createNodeHandler<P, R extends IncomingMessage = IncomingMessage>(
  sync: SynclithServer<P>,
  options: NodeHandlerOptions<P, R>,
): NodeHandler<R> {
  const answer = createProtocolHandler(sync, options);

  const handle = async (request: R, response: ServerResponse, path: string): Promise<void> => {
    const { status, headers, body } = await answer(
      {
        method: request.method ?? 'GET',
        path,
        header: (name) => {
          const value = request.headers[name];
          return Array.isArray(value) ? value.join(', ') : value;
        },
        json: () => bodyOf(request),
      },
      request,
    );
    // Normal: the tab was closed, or the user signed out. Or somebody else has answered in the
    // meantime, for example a middleware that limits the time for a request.
    if (response.destroyed || response.headersSent) return;
    response.writeHead(status, {
      ...headers,
      ...(body === null ? {} : { 'Content-Length': Buffer.byteLength(body) }),
    });
    response.end(body);
  };

  return (request, response, next) => {
    const path = request.url ?? '/';
    // Somewhere else. Whatever comes next may know the address.
    if (next && pathBelow(options.basePath ?? '', path) === null) return next();
    // Nobody waits for the result, so a failure would end the process.
    handle(request, response, path).catch((error: unknown) => {
      sync.report(error, 'an answer could not be sent');
      response.destroy();
    });
  };
}

/** Reads the body, unless a middleware such as `express.json()` was faster. */
function bodyOf(request: IncomingMessage & { body?: unknown }): unknown {
  // A body without content counts as unread, although its end has come and gone.
  if (!request.readableDidRead && !request.readableEnded) return readJson(request);
  const { body } = request;
  if (body === undefined) {
    throw new ProtocolError('bad_request', 'The body has been read by somebody else.');
  }
  return typeof body === 'string' || body instanceof Uint8Array ? parseJson(body) : body;
}

/**
 * Not with `for await`: leaving the loop early would destroy the connection, and the client would
 * never learn what was wrong.
 */
function readJson(request: IncomingMessage): Promise<unknown> {
  const body = new Body(request.headers['content-length']);
  return new Promise((resolve, reject) => {
    const add = (chunk: Buffer) => {
      try {
        body.add(chunk);
      } catch (error) {
        // What still arrives is thrown away.
        request.off('data', add).resume();
        reject(error);
      }
    };
    request.on('data', add);
    request.once('end', () => {
      try {
        resolve(body.parse());
      } catch (error) {
        reject(error);
      }
    });
    // The answer to this is never sent, because there is nobody left to send it to.
    const gone = () => reject(new ProtocolError('bad_request', 'The client has gone away.'));
    request.once('error', gone);
    request.once('close', gone);
  });
}
