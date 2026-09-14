import { describe, it, expect } from 'vitest';
import { createLogger, logger } from '../logger';

describe('logger', () => {
  it('creates a base logger', () => {
    expect(logger).toBeDefined();
    expect(logger.info).toBeTypeOf('function');
    expect(logger.error).toBeTypeOf('function');
    expect(logger.warn).toBeTypeOf('function');
    expect(logger.debug).toBeTypeOf('function');
  });

  it('creates a child logger with component name', () => {
    const childLogger = createLogger('test-component');
    expect(childLogger).toBeDefined();
    expect(childLogger.info).toBeTypeOf('function');
  });

  it('child logger has inherited methods', () => {
    const childLogger = createLogger('test-component');
    expect(childLogger.error).toBeTypeOf('function');
    expect(childLogger.warn).toBeTypeOf('function');
    expect(childLogger.debug).toBeTypeOf('function');
  });
});
