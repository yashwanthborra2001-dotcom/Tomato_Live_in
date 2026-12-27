const app = require('./app');
const config = require('./config');
const { startWorker } = require('./worker');

if (process.env.NODE_ENV === 'production' && config.jwtSecret === 'dev-secret-change-me') {
  throw new Error('Set JWT_SECRET');
}
app.listen(config.port, () => console.log(`Tomato Live on :${config.port}`));
if (config.runWorker) startWorker();
