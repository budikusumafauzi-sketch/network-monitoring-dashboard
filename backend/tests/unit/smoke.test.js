'use strict';

const pkg = require('../../package.json');

describe('backend tooling smoke test', () => {
  it('declares Node >= 22.15 engine and retains core dependencies', () => {
    expect(pkg.engines.node).toBe('>=22.15.0');
    expect(pkg.dependencies['express-validator']).toBeDefined();
    expect(pkg.dependencies.sequelize).toBeDefined();
    expect(pkg.devDependencies.nodemon).toBeDefined();
    expect(pkg.devDependencies['sequelize-cli']).toBeDefined();
    expect(pkg.devDependencies['pino-pretty']).toBeDefined();
    expect(pkg.dependencies.nodemon).toBeUndefined();
    expect(pkg.dependencies['sequelize-cli']).toBeUndefined();
    expect(pkg.dependencies['pino-pretty']).toBeUndefined();
  });
});
