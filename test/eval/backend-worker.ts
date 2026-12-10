import { createServer } from '../../src/server';

const app = createServer();
const stop = () => { void app.close().then(() => process.exit(0), () => process.exit(1)); };
process.on('disconnect', stop);

void app.listen({ host: '127.0.0.1', port: 0 }).then(url => {
  process.send?.({ url });
}, error => {
  console.error(error);
  process.exit(1);
});
