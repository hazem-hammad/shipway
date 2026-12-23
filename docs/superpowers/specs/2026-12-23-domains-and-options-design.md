# Domains and project options

**Why.** Shipway served every project at `<name>.<one base domain>`, with one wildcard certificate and
one Cloudflare zone. A client's own domain, or a second company domain, was not possible, and most
hosting and build settings were fixed in code. Coolify is the reference for what people expect; only
what fits a small tool without containers is taken from it.

## Approaches considered

1. **Several base domains plus custom domains per project** (chosen). Base domains keep the wildcard
   certificate, so a new project is still online in seconds. A custom domain gets its own certificate.
2. Only custom domains, each with its own certificate. Simpler, but every new project would wait for a
   certificate and use up Let's Encrypt's weekly limit.
3. Replace nginx with a proxy that issues certificates by itself (what Coolify does). It would change
   how every live project is served.

## Domains

- The **main domain** stays in settings (`base_domain`): the dashboard, the mail page and every
  existing project use it. Nothing changes for them after the update.
- **More base domains** live in `base_domains`. Adding one finds its Cloudflare zone (with the saved
  token or a token of its own) and gets a `*.<domain>` certificate through DNS. One can be the default
  for new projects. A base domain in use cannot be removed.
- A project's **built-in address** is `<name>.<its base domain>`. Moving a project can change both parts.
- **Custom domains** live in `project_domains`. Each either serves the project or redirects to its main
  address, and one can be the main address. Steps for a new one:
  1. If the domain is in a Cloudflare zone Shipway can edit, the A record is made. A record that points
     somewhere else is never changed. Otherwise the page shows the record to add by hand.
  2. If a base domain's certificate already covers the name, it is used.
  3. Else Shipway opens the domain on port 80, checks that it really reaches this server, and only then
     asks Let's Encrypt for a certificate. A failure is shown with its reason and a Retry button.
- Changing the main address also changes it in the project's env, like moving the subdomain does.
- Only records Shipway made, still pointing at this server, are ever deleted.
- Certificates are made by the root helper with three new verbs. It checks every name itself and never
  deletes a certificate that nginx still uses.

## Project options

One JSON column, `projects.options`, read through `lib/projectoptions.ts`, which supplies the defaults.
The defaults reproduce the previous fixed values, so an existing project's files do not change.

| Group | Options |
|---|---|
| Build | folder inside the repository, watch paths, releases to keep, deploy hook URL |
| Health | tries, seconds between them, seconds to wait for the port |
| Web | upload limit, request time limit, path redirects, allowed IP addresses, hide from search engines, security headers, single-page fallback, maintenance page |
| Process | memory limit, CPU limit, stop time |

Also: a commit message containing `[skip deploy]` is not deployed, a Logs tab, and start, stop and
restart for a project's process.

**Left out:** preview deployments per pull request, containers, one-click services and several servers.
