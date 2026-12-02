import os from 'node:os';
import pino from 'pino';
import { config } from '../config';

/** JSON logs to stdout; the container runtime collects and rotates them. */
export const logger = pino({
  level: config.logLevel,
  base: { service: 'wallet-api', hostname: os.hostname(), pid: process.pid },
  timestamp: pino.stdTimeFunctions.isoTime,
  redact: ['req.headers.authorization', 'req.headers.cookie'],
});
