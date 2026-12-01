import { getRequestConfig } from 'next-intl/server';
import { routing } from './routing';

/**
 * The locale comes from the URL (via the proxy's next-intl routing), never
 * from the profile. Previously a signed-in user's `profiles.locale` (which
 * defaults to 'en' for every new — even anonymous — profile) overrode the URL,
 * so Spanish visitors saw English text under /es URLs the moment a session
 * existed. A user's saved preference is applied by setting the NEXT_LOCALE
 * cookie at sign-in and when they switch language (see signInWithPassword /
 * updateLocale), which the proxy uses to pick the URL locale.
 */
export default getRequestConfig(async ({ requestLocale }) => {
  let locale = await requestLocale;

  if (!locale || !routing.locales.includes(locale as (typeof routing.locales)[number])) {
    locale = routing.defaultLocale;
  }

  return {
    locale,
    messages: (await import(`../../messages/${locale}.json`)).default
  };
});
