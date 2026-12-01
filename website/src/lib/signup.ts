/**
 * Waitlist or sign-up (ARCHITECTURE.md, decision 215): the website offers
 * whichever the installation it belongs to has. It asks the API
 * (`GET /api/v1/signup` on the console's host, a public answer) in the
 * browser, so the one switch stays madAuth's SIGNUP and the site never
 * says the opposite of what the console does. Elements with
 * `data-when="closed"` show while sign-up is closed, and when the answer
 * does not come; `data-when="open"` ones once it says `open`
 * (`src/styles/signup.css`).
 */

/** The console (dashboard and API) of the hosted service, where the website's forms and links go unless CONSOLE_URL names another. */
export const HOSTED_CONSOLE = 'https://console.openupstream.com';

/** CONSOLE_URL, or the hosted service's, without a trailing slash. */
export const consoleUrl = (value: string | undefined): string => (value === undefined || value.trim() === '' ? HOSTED_CONSOLE : value.trim()).replace(/\/+$/, '');

/**
 * The script in every page's head: it points links marked
 * `data-console="<path>"` at the console, and marks the page with
 * `data-signup="open"` on `<html>` once the API says sign-up is open.
 */
export const signupScript = (console: string): string => `(() => {
  const consoleUrl = ${JSON.stringify(console)};
  const point = () => {
    for (const link of document.querySelectorAll('a[data-console]')) link.href = consoleUrl + link.dataset.console;
  };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', point);
  else point();
  fetch(consoleUrl + '/api/v1/signup')
    .then((response) => (response.ok ? response.json() : undefined))
    .then((answer) => {
      if (answer !== undefined && answer.signup === 'open') document.documentElement.dataset.signup = 'open';
    })
    .catch(() => {});
})();`;
