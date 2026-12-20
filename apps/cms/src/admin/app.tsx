import type { StrapiApp } from '@strapi/strapi/admin';
import { PublishingPanel } from './components/PublishingPanel';

export default {
  config: {
    locales: [],
  },
  bootstrap(app: StrapiApp) {
    (app.getPlugin('content-manager') as any).apis.addEditViewSidePanel([PublishingPanel]);
  },
};
