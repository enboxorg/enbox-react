import { createApplication, type BrowserApplicationOptions } from '@enbox/browser';

import app from '../app.json' with { type: 'json' };
import { TaskBoardStore } from '../features/tasks/store.js';

// Uses the free dev wallet by default (no invite required; data may be wiped).
// Override `walletUrl` or `wallets` to target a custom or self-hosted wallet.
export const applicationOptions = {
  stores: { tasks: TaskBoardStore },
  wallet: {
    appName: app.name,
    applicationId: app.id,
    walletUrl: 'https://dev-wallet.enbox.id',
    ...(import.meta.env.DEV ? { preferredMethod: 'browser' as const } : {}),
  },
} satisfies BrowserApplicationOptions;

let application: ReturnType<typeof createApplication> | undefined;

/** One application owner for this page, shared by React and application controllers. */
export function getApplication() {
  return application ??= createApplication(applicationOptions);
}
