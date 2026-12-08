'use strict';

const { getEnv } = require('./src/config/env');
const env = getEnv();
const { createLogger } = require('./src/utils/logger');
const app = require('./app');

const log = createLogger({
  level: env.LOG_LEVEL,
  mode: env.DATA_MODE,
  service: env.SERVICE_NAME,
  nodeEnv: env.NODE_ENV,
});

app.listen(env.PORT, () => {
  log.info({ port: env.PORT }, 'NOC API server started');
});
