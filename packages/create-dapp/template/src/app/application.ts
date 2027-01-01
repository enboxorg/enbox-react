import { createApplication, type BrowserApplicationOptions } from '@enbox/browser';

import app from '../app.json' with { type: 'json' };
import { TaskBoardStore } from '../features/tasks/store.js';

// Defaults to the free dev wallet (`https://dev-wallet.enbox.id`, ephemeral data)
// via `@enbox/browser` while keeping the modal's "More" option for custom wallets.
// Pass `walletUrl` to pin one wallet, or `wallets` (without `walletUrl`) for a custom catalog.
export const applicationOptions = {
  stores: { tasks: TaskBoardStore },
  wallet: {
    appName: app.name,
    applicationId: app.id,
    ...(import.meta.env.DEV ? { preferredMethod: 'browser' as const } : {}),
  },
} satisfies BrowserApplicationOptions;

let application: ReturnType<typeof createApplication> | undefined;

/** One application owner for this page, shared by React and application controllers. */
export function getApplication() {
  return application ??= createApplication(applicationOptions);
}
