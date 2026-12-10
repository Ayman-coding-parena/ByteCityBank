import Fastify from 'fastify';
import { ack } from './bank';
import { handle } from './gatekeeper';

export function createServer() {
  const server = Fastify({ logger: { level: 'error' } });
  server.removeAllContentTypeParsers();
  server.addContentTypeParser('*', { parseAs: 'string' }, (_request, body, done) => done(null, body));
  server.get('/', async () => ({ status: 'ok' }));
  server.get('/health', async () => ({ status: 'ok' }));
  server.post('/decide', async (request, reply) => {
    try {
      const raw = typeof request.body === 'string' ? request.body : '';
      const { status, body } = await handle(raw);
      return reply.code(status).send(body);
    } catch (error) {
      request.log.error({ err: error }, 'Unexpected error while deciding event');
      const { status, body } = ack();
      return reply.code(status).send(body);
    }
  });
  return server;
}

if (require.main === module) {
  createServer().listen({ host: '0.0.0.0', port: Number(process.env.PORT ?? 3000) }).catch(error => {
    console.error(error);
    process.exitCode = 1;
  });
}
