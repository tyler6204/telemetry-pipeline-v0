type LogLevel = 'debug' | 'info' | 'warn' | 'error';

const LEVEL_PRIORITY: Record<LogLevel, number> = {
  debug: 0,
  info: 1,
  warn: 2,
  error: 3,
};

// colors so the terminal output isn't just a wall of white text
const COLORS = {
  reset: '\x1b[0m',
  dim: '\x1b[2m',
  debug: '\x1b[36m', // cyan
  info: '\x1b[32m', // green
  warn: '\x1b[33m', // yellow
  error: '\x1b[31m', // red
  meta: '\x1b[90m', // gray
};

const VALID_LEVELS: readonly LogLevel[] = ['debug', 'info', 'warn', 'error'];
const envLevel = process.env.LOG_LEVEL as LogLevel | undefined;
const currentLevel: LogLevel = envLevel && VALID_LEVELS.includes(envLevel) ? envLevel : 'info';

function shouldLog(level: LogLevel): boolean {
  return LEVEL_PRIORITY[level] >= LEVEL_PRIORITY[currentLevel];
}

function formatMessage(level: LogLevel, message: string, meta?: Record<string, unknown>): string {
  const timestamp = new Date().toISOString();
  const color = COLORS[level];
  const label = level.toUpperCase().padEnd(5);
  const base = `${COLORS.dim}[${timestamp}]${COLORS.reset} ${color}${label}${COLORS.reset} ${message}`;
  if (meta && Object.keys(meta).length > 0) {
    return `${base} ${COLORS.meta}${JSON.stringify(meta)}${COLORS.reset}`;
  }
  return base;
}

export const logger = {
  debug(message: string, meta?: Record<string, unknown>): void {
    if (shouldLog('debug')) console.debug(formatMessage('debug', message, meta));
  },
  info(message: string, meta?: Record<string, unknown>): void {
    if (shouldLog('info')) console.log(formatMessage('info', message, meta));
  },
  warn(message: string, meta?: Record<string, unknown>): void {
    if (shouldLog('warn')) console.warn(formatMessage('warn', message, meta));
  },
  error(message: string, meta?: Record<string, unknown>): void {
    if (shouldLog('error')) console.error(formatMessage('error', message, meta));
  },
};
