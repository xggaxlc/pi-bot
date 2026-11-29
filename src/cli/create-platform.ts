import { Platform } from '../runtime/platform.js';
import { buildExtensions, closeCodemodeSandbox } from '../plugins/index.js';

export function createPlatform(): Platform {
  return new Platform({ buildExtensions, closeCodemodeSandbox });
}
export { Platform };
