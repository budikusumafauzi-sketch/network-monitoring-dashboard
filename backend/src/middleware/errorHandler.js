'use strict';
// @ts-check

const { ZodError } = require('zod');
const { logger } = require('../utils/logger');

/**
 * Uniform 404 handler for unknown API routes (R-API-02, R-API-10).
 */
function notFoundHandler(_req, res) {
  res.status(404).json({
    success: false,
    code: 'NOT_FOUND',
    message: 'Resource not found',
  });
}

/**
 * Centralized Express error handler.
 * Always emits `{ success: false, code, message, details? }` and never leaks stack traces
 * or raw 5xx internal error messages to clients (R-API-02, R-SEC-25, closes D-18).
 * @param {any} err
 * @param {any} req
 * @param {import('express').Response} res
 * @param {import('express').NextFunction} _next
 */
function errorHandler(err, req, res, _next) {
  if (res.headersSent) return;

  if (err instanceof ZodError) {
    res.status(400).json({
      success: false,
      code: 'VALIDATION_ERROR',
      message: 'Invalid request',
      details: err.issues.map((i) => ({
        path: i.path.join('.'),
        message: i.message,
      })),
    });
    return;
  }

  if (err && err.type === 'entity.too.large') {
    res.status(413).json({
      success: false,
      code: 'PAYLOAD_TOO_LARGE',
      message: 'Request body exceeds allowed size limit',
    });
    return;
  }

  if (err instanceof SyntaxError && err.status === 400 && 'body' in err) {
    res.status(400).json({
      success: false,
      code: 'INVALID_JSON',
      message: 'Malformed JSON request body',
    });
    return;
  }

  if (err && err.name === 'SequelizeUniqueConstraintError') {
    res.status(409).json({
      success: false,
      code: 'CONFLICT',
      message: 'A record with those unique values already exists',
    });
    return;
  }

  if (err && err.name === 'SequelizeForeignKeyConstraintError') {
    res.status(422).json({
      success: false,
      code: 'INVALID_REFERENCE',
      message: 'Referenced record does not exist',
    });
    return;
  }

  const rawStatus = Number(err && (err.status || err.statusCode));
  const status = rawStatus >= 400 && rawStatus <= 599 ? rawStatus : 500;
  const log = req && req.log ? req.log : logger;

  if (status >= 500) {
    log.error({ err, status, req_id: req && req.id }, 'Unhandled server error');
    res.status(status).json({
      success: false,
      code: 'INTERNAL_ERROR',
      message: 'Internal server error',
    });
    return;
  }

  /** @type {Record<string, unknown>} */
  const payload = {
    success: false,
    code: (err && err.code) || 'REQUEST_ERROR',
    message: (err && err.message) || 'Request failed',
  };
  if (err && err.details !== undefined) {
    payload.details = err.details;
  }
  res.status(status).json(payload);
}

module.exports = {
  errorHandler,
  notFoundHandler,
};
