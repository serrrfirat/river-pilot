import type { Config } from '../../types';

/**
 * A model reference (`<provider>/<model>`) as the app names it: the model,
 * and the provider's name from the config, without asking the host.
 */
export function modelLabel(
  id: string,
  config: Pick<Config, 'providers'>,
): {
  name: string;
  provider: string;
} {
  const slash = id.indexOf('/');
  if (slash < 0) return { name: id, provider: '' };
  const providerId = id.slice(0, slash);
  const served = id.slice(slash + 1);
  const provider = config.providers.find((each) => each.id === providerId);
  const name = served.slice(served.lastIndexOf('/') + 1) || served;
  return { name, provider: provider?.name || providerId };
}
