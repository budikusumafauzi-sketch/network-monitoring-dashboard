'use strict';

const { getEnv } = require('./src/config/env');
const env = getEnv();
const app = require('./app');

app.listen(env.PORT, () => {
  process.stdout.write(`Server running on port ${env.PORT} (mode=${env.DATA_MODE})\n`);
});
