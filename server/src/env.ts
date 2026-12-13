import path from 'node:path';
import { fileURLToPath } from 'node:url';

const currentDir = path.dirname(fileURLToPath(import.meta.url));
const serverRoot = path.resolve(currentDir, '..');
const repoRoot = path.resolve(serverRoot, '..');

// Load environment variables deterministically from server/.env then repoRoot/.env
for (const envPath of [path.join(serverRoot, '.env'), path.join(repoRoot, '.env')]) {
  try {
    process.loadEnvFile(envPath);
  } catch {
    // Ignore missing .env file
  }
}
