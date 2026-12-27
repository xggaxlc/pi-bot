import React from 'react';
import { defineClientPlugin } from 'pi-bot/client';
import './client/styles.css';
import { CcRemoteTab } from './client/CcRemoteTab';
import { getCopy } from './client/i18n';

export { CcRemoteTab } from './client/CcRemoteTab';

export default defineClientPlugin({
  apply(ctx) {
    const offTab = ctx.slots.registerKeyed(
      'app.settings.tab',
      'cc-remote',
      () => <CcRemoteTab />,
      {
        meta: {
          id: 'cc-remote',
          label: (locale?: string) => getCopy(locale ?? 'zh-Hans').tabLabel,
          group: 'extensions',
        } as never,
        order: 35,
      },
    );
    ctx.effect(() => offTab);
  },
});
