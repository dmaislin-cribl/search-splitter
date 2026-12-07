# Security

## Reporting

Report a vulnerability privately with GitHub's **Report a vulnerability** (Security tab of this
repo), not in a public issue. Include the version and steps to reproduce. The authors are
community maintainers, so expect a best-effort response.

## What the app can touch

Search Splitter runs inside Cribl with the permissions listed in `config/policies.yml`. Each grant
is described in the README's Permissions section.

- **Search:** it runs and cancels its own search jobs. It also creates and deletes its own cache
  datasets (`SearchChunker2_Cache_*`).
- **Stream (only when a run routes to Stream):**
  - It adds and removes its own Routes, Output Routers and Lake Destinations (`search_splitter_*`).
  - It can turn on the `in_cribl_http` Source.
  - It commits only the files it changed and deploys the Worker Group.

  Cribl policies can't limit writes to an id prefix. So the outputs grant is broader than the app
  uses, and the code refuses any other id (`assertAppId`).
- **Secrets:** the app stores no credentials. Alerts go through Cribl notification targets, and data through Cribl Destinations, so their credentials stay in Cribl.

## Supported versions

Only the latest release is supported. Older releases are deleted.
