import 'dotenv/config';

function int(name, fallback) {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  const n = Number.parseInt(raw, 10);
  return Number.isFinite(n) ? n : fallback;
}

function str(name, fallback) {
  const raw = process.env[name];
  return raw === undefined || raw === '' ? fallback : raw;
}

// Same variable names as the bot's .env, so both can read one file.
export const config = {
  host: str('HOST', '0.0.0.0'),
  port: int('PORT', 8080),
  logLevel: str('LOG_LEVEL', 'info'),

  db: {
    host: str('DB_HOST', 'localhost'),
    port: int('DB_PORT', 5432),
    user: str('DB_USER', 'marketbot'),
    password: str('DB_PASSWORD', 'marketbot123'),
    database: str('DB_NAME', 'marketbot'),
    ssl: str('DB_SSLMODE', 'disable') !== 'disable',
  },

  redis: {
    host: str('REDIS_HOST', 'localhost'),
    port: int('REDIS_PORT', 6379),
    password: str('REDIS_PASSWORD', undefined),
    db: int('REDIS_DB', 0),
  },

  // Kafka, for the market page's exchange (marketbot-engine). Empty disables it:
  // every other page works without Kafka.
  kafka: {
    brokers: str('KAFKA_BROKERS', '')
      .split(',')
      .map((b) => b.trim())
      .filter(Boolean),
    clientId: str('KAFKA_CLIENT_ID', 'marketbot-api'),
  },

  // Only a fallback: the bot publishes the interval it actually records at.
  tickerHistoryIntervalSeconds: Number(str('TICKER_HISTORY_INTERVAL_SECONDS', '10')) || 10,
};
