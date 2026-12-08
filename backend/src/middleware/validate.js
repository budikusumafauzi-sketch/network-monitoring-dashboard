'use strict';
// @ts-check

const { param, query, header, validationResult } = require('express-validator');

/**
 * Validate `req.body` with a Zod schema (R-CODE-07, ADR-04).
 * Boundary rule: Zod validates JSON bodies; express-validator validates params/query/headers.
 * @param {import('zod').ZodTypeAny} schema
 * @returns {import('express').RequestHandler}
 */
function validateBody(schema) {
  return (req, _res, next) => {
    try {
      req.body = schema.parse(req.body);
      return next();
    } catch (err) {
      return next(err); // Mapped to 400 VALIDATION_ERROR by errorHandler
    }
  };
}

/**
 * Collect `express-validator` results for params/query/headers and map to the
 * unified `VALIDATION_ERROR` shape (R-API-02, SKILL P-02).
 * @type {import('express').RequestHandler}
 */
function checkRequest(req, _res, next) {
  const result = validationResult(req);
  if (result.isEmpty()) return next();
  return next(
    Object.assign(new Error('Invalid request'), {
      status: 400,
      code: 'VALIDATION_ERROR',
      details: result.array().map((e) => ({
        path: 'path' in e ? String(e.path) : '',
        message: String(e.msg),
      })),
    })
  );
}

/**
 * Reusable express-validator chain for positive signed INT route params.
 * @param {string} [name]
 */
function idParam(name = 'id') {
  return param(name)
    .trim()
    .matches(/^\d+$/)
    .withMessage(`${name} must be a positive integer`)
    .isInt({ min: 1, max: 2147483647 })
    .withMessage(`${name} must be between 1 and 2147483647`)
    .toInt();
}

/**
 * Reusable express-validator chains for standard offset pagination (R-API-09).
 * @param {{ defaultLimit?: number, maxLimit?: number }} [opts]
 */
function paginationQuery(opts = {}) {
  const defaultLimit = opts.defaultLimit ?? 50;
  const maxLimit = opts.maxLimit ?? 200;
  return [
    query('page')
      .optional()
      .isInt({ min: 1, max: 100000 })
      .withMessage('page must be an integer >= 1')
      .toInt()
      .default(1),
    query('limit')
      .optional()
      .isInt({ min: 1, max: maxLimit })
      .withMessage(`limit must be an integer between 1 and ${maxLimit}`)
      .toInt()
      .default(defaultLimit),
  ];
}

/**
 * Reusable express-validator chains for allowlisted sort/order query params (R-SEC-10).
 * @param {readonly string[]} allowedFields
 */
function sortQuery(allowedFields) {
  return [
    query('sort')
      .optional()
      .isString()
      .isIn([...allowedFields])
      .withMessage(`sort must be one of: ${allowedFields.join(', ')}`),
    query('order')
      .optional()
      .isString()
      .toLowerCase()
      .isIn(['asc', 'desc'])
      .withMessage('order must be asc or desc'),
  ];
}

/**
 * Reusable express-validator chain for bounded free-text search queries.
 * @param {string} [field]
 * @param {number} [maxLen]
 */
function searchQuery(field = 'q', maxLen = 200) {
  return query(field)
    .optional()
    .isString()
    .trim()
    .isLength({ max: maxLen })
    .withMessage(`${field} must be at most ${maxLen} characters`);
}

/**
 * Reusable express-validator chain for the CSRF double-check header (`X-Requested-With: noc`).
 */
function csrfHeader() {
  return header('x-requested-with')
    .equals('noc')
    .withMessage('X-Requested-With header must equal "noc"');
}

/**
 * Map a validated sort key strictly through an explicit SQL column allowlist (R-SEC-10).
 * @template T
 * @param {string | undefined} key
 * @param {Record<string, T>} allowlist
 * @param {T} fallback
 * @returns {T}
 */
function resolveSort(key, allowlist, fallback) {
  if (key && Object.prototype.hasOwnProperty.call(allowlist, key)) {
    return allowlist[key];
  }
  return fallback;
}

module.exports = {
  validateBody,
  checkRequest,
  idParam,
  paginationQuery,
  sortQuery,
  searchQuery,
  csrfHeader,
  resolveSort,
};
