import { SYSTEM_ENV } from './utils';

/** Child helpers run only bundled code and receive no provider settings, workflow commands or Node preload flags. */
export function workerEnv(): NodeJS.ProcessEnv {
  const names = [...SYSTEM_ENV, 'RUNNER_ENVIRONMENT', 'RUNNER_TEMP', 'RUNNER_TOOL_CACHE', 'NODE_EXTRA_CA_CERTS', 'SSL_CERT_FILE', 'SSL_CERT_DIR',
    'NODE_USE_ENV_PROXY', 'ALL_PROXY', 'GITHUB_API_URL', 'LANG'];
  const env: NodeJS.ProcessEnv = {};
  for (const name of names) if (process.env[name] !== undefined) env[name] = process.env[name];
  return env;
}
