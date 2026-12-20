import { tmpdir } from 'node:os';
import { join } from 'node:path';

// Isolate unit/integration test telemetry from the user's global ~/.spector/spector.log.
if (!process.env.SPECTOR_LOG_PATH?.trim()) {
  process.env.SPECTOR_LOG_PATH = join(tmpdir(), `spector-test-${process.pid}.log`);
}
