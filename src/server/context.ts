import type { AppConfig } from './config.js';
import type { DB } from './db/index.js';
import type { Logger } from './lib/logger.js';

export interface AppContext {
  db: DB;
  config: AppConfig;
  log: Logger;
}
