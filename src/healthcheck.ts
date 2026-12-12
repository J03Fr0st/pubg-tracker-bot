import { DEFAULT_HEALTH_FILE_PATH } from './config/config';
import { evaluateHealthStatus, readHealthStatusFile } from './utils/health-status.util';

const filePath = process.env.HEALTH_FILE_PATH?.trim() || DEFAULT_HEALTH_FILE_PATH;
const snapshot = readHealthStatusFile(filePath);
const result = evaluateHealthStatus(snapshot);

if (!result.healthy) {
  console.error(`Healthcheck failed: ${result.reason}`);
  process.exit(1);
}

process.exit(0);
