import { readFileSync, writeFileSync } from 'node:fs';
import starlight from '@astrojs/starlight';
import type { AstroIntegration } from 'astro';
import { defineConfig } from 'astro/config';
import starlightLinksValidator from 'starlight-links-validator';
import starlightLlmsTxt from 'starlight-llms-txt';
import { cliReference } from './src/lib/cli-reference.ts';
import { consoleUrl, signupScript } from './src/lib/signup.ts';

/**
 * Writes the `oup` reference page from `cli/README.md` before the content
 * is read, for `dev`, `build` and `check` alike. The page is not checked
 * in; a README without the markers fails the build.
 */
const cliReferencePage: AstroIntegration = {
    name: 'cli-reference',
    hooks: {
        'astro:config:setup': ({ addWatchFile }) => {
            const readme = new URL('../cli/README.md', import.meta.url);
            // `astro dev` starts again, and so writes the page again, when the README changes.
            addWatchFile(readme);
            const page = cliReference(readFileSync(readme, 'utf8'));
            if (!page.ok) {
                throw new Error(page.error);
            }
            writeFileSync(new URL('./src/content/docs/docs/reference/cli.md', import.meta.url), page.value);
        },
    },
};

export default defineConfig({
    site: 'https://openupstream.com',
    integrations: [
        cliReferencePage,
        starlight({
            title: 'openupstream',
            description: 'Open source cloud infrastructure, hosted in the EU or self-hosted on your servers: Postgres, object storage, static sites, containers and Front Functions.',
            social: [{ icon: 'github', label: 'GitHub', href: 'https://github.com/openupstream/openupstream' }],
            editLink: { baseUrl: 'https://github.com/openupstream/openupstream/edit/main/website/' },
            // Waitlist or sign-up, whichever the console at CONSOLE_URL has (src/lib/signup.ts, ARCHITECTURE.md decision 215).
            head: [{ tag: 'script', content: signupScript(consoleUrl(process.env['CONSOLE_URL'])) }],
            customCss: ['./src/styles/signup.css'],
            // The validator knows the Markdown pages only; these three are pages of src/pages.
            plugins: [starlightLinksValidator({ exclude: ['/waitlist/', '/imprint/', '/privacy/'] }), starlightLlmsTxt()],
            sidebar: [
                {
                    label: 'Products',
                    items: [
                        { label: 'Postgres', slug: 'postgres' },
                        { label: 'Object storage', slug: 'object-storage' },
                        { label: 'Static sites', slug: 'static-sites' },
                        { label: 'Containers', slug: 'containers' },
                        { label: 'Front Functions', slug: 'front-functions' },
                    ],
                },
                {
                    label: 'Start here',
                    items: [
                        { label: 'Overview', slug: 'docs' },
                        { label: 'Getting started', slug: 'docs/getting-started' },
                        { label: 'Accounts, Projects and Sites', slug: 'docs/concepts' },
                    ],
                },
                {
                    label: 'Guides',
                    items: [
                        { label: 'Databases', slug: 'docs/databases' },
                        { label: 'Cloudflare Workers', slug: 'docs/cloudflare-workers' },
                        { label: 'Buckets', slug: 'docs/buckets' },
                        { label: 'Static sites', slug: 'docs/static-sites' },
                        { label: 'Services', slug: 'docs/services' },
                        { label: 'Jobs', slug: 'docs/jobs' },
                        { label: 'Deploy from Git', slug: 'docs/deploy-from-git' },
                        { label: 'Front Functions', slug: 'docs/front-functions' },
                        { label: 'Domains and Routes', slug: 'docs/domains' },
                        { label: 'DNS', slug: 'docs/dns' },
                        { label: 'Secrets', slug: 'docs/secrets' },
                        { label: 'Keys', slug: 'docs/keys' },
                        { label: 'Logs', slug: 'docs/logs' },
                        { label: 'Alerts', slug: 'docs/alerts' },
                        { label: 'Usage and billing', slug: 'docs/billing' },
                    ],
                },
                {
                    label: 'Reference',
                    items: [
                        { label: 'oup command line', slug: 'docs/reference/cli' },
                        { label: 'HTTP API', slug: 'docs/reference/api' },
                        { label: 'TypeScript SDK', slug: 'docs/reference/sdk' },
                        { label: 'Running it yourself', slug: 'docs/self-hosting' },
                    ],
                },
                {
                    label: 'Legal',
                    items: [
                        { label: 'Imprint', link: '/imprint/' },
                        { label: 'Privacy', link: '/privacy/' },
                    ],
                },
            ],
        }),
    ],
});
