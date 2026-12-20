# External CMS Platform: MySQL and PostgreSQL Architecture

**Date:** 20 December 2026  
**Document type:** Architecture addendum to the Best CMS Feature Specification  
**Status:** Proposed product architecture and implementation requirements; no software has been built or deployed by this document.

## 1. Decision and product direction

Build a standalone content platform that can manage content for multiple websites through documented APIs, SDKs, plugins and publishing connectors. Offer **MySQL and PostgreSQL as alternative storage engines for a CMS deployment**. Treat connections to an existing website's database as a separate, explicitly configured integration capability.

The product should support these three requirements independently:

| Requirement | Meaning | Recommended implementation |
| --- | --- | --- |
| Choose the CMS database | The CMS installation stores its own content and settings in MySQL or PostgreSQL | Select one supported engine during provisioning; keep its configuration stable while the installation runs |
| Connect websites using different technology | A client website can use WordPress, PHP, Next.js, another framework or a static build | Deliver content over HTTP APIs, publish through an existing platform API, or integrate a plugin/SDK |
| Connect existing MySQL/PostgreSQL data | The platform reads selected records from a customer's existing data source | Use a dedicated connector with field mapping, ownership rules and a separate permission boundary |

**A website does not need to use the same database as the external CMS.** For example, a CMS backed by PostgreSQL can publish to a WordPress website backed by MySQL through WordPress's API. A static website may consume CMS content during its build without owning any database.

The meaningful product promise is: **“Connect supported websites through APIs, plugins and SDKs; run the CMS on MySQL or PostgreSQL.”** A URL alone cannot make an arbitrary site's content editable. The site owner must provide a supported integration route, and the website must render the content the platform supplies.

## 2. What changes from the earlier stack recommendation

The original feature specification remains the capability catalogue. This addendum resolves the architecture questions raised by the product being an external tool.

| Earlier assumption | Clarified product requirement |
| --- | --- |
| The CMS is developed alongside a particular Next.js website | The CMS is an independent product serving existing and new websites |
| Vercel hosts the public client websites | Clients can retain their hosting; Vercel can host our management portal and reference integrations |
| Payload is the suggested content foundation | Strapi is the suggested foundation when both CMS database engines must be officially supported |
| One website's content model drives the implementation | The platform manages organizations, sites, connectors, capabilities and publication destinations |
| Publishing means content is published in the CMS | Publication has a separate delivery status for every destination |
| Database compatibility is the main connection requirement | Website APIs, permissions, field mapping and rendering determine integration compatibility |

Payload's official database adapter list currently covers MongoDB, PostgreSQL and SQLite. That limitation matters if the **CMS itself** must run on MySQL. It does not prevent a Payload installation from serving an external MySQL-backed website through an API. [S1]

For the requested database choice, Strapi's current documentation supports MySQL and PostgreSQL, with MySQL 8.4 and PostgreSQL 17 listed as recommended versions. The selected release's compatibility matrix must be checked before implementation. [S2]

## 3. Architecture boundaries

### 3.1 CMS-owned storage

The CMS owns editorial records, approved revisions, schema definitions, site configuration, publication jobs and connector mappings. Its selected database is an implementation detail of that deployment.

### 3.2 Website-owned systems

The website or connected business system owns its application code, rendering templates and operational records. Orders, appointments, inventory, customer accounts and payments remain authoritative in the relevant business system unless a separately scoped migration changes that ownership.

### 3.3 Connector layer

Connectors translate between the platform's content model and a destination's capabilities. They handle authentication, field mapping, media transfer, external identifiers, delivery status and reconciliation.

### 3.4 Delivery API

Websites that use the platform as their content source read approved, published content through a stable delivery API. Management and preview endpoints are separate from public delivery. A browser must never receive a CMS administrator credential or an external database credential.

```mermaid
flowchart TD
    A["Editors and client teams"] --> B["Platform portal and CMS API"]
    B --> C["CMS database: MySQL or PostgreSQL"]
    B --> D["Published content API"]
    B --> E["Queue and connector workers"]
    D --> F["Websites that render CMS content"]
    E --> G["Existing CMS and website APIs"]
    H["External databases and APIs"] --> E
    E --> B
```

This diagram describes responsibilities. It does not require every box to become a separate microservice. Start with a modular application and a separate worker process; split services when workload or isolation requirements justify it.

## 4. Recommended stack

| Layer | Recommendation | Boundary or implementation note |
| --- | --- | --- |
| Product portal | Next.js, React and TypeScript | Organizations, site connections, publication status, billing and custom workflows |
| Portal UI | Tailwind CSS and shadcn/ui | Shared design system for our product interfaces |
| Content core | Strapi 5 | Configure editorial models and access rules; extend its supported APIs |
| Editorial admin | Strapi admin with scoped extensions | A separate Next.js portal does not automatically replace Strapi's editing UI |
| CMS database | MySQL or PostgreSQL | One engine per content deployment; both are tested product configurations |
| CMS persistence layer | Strapi's database layer | Keep schema ownership in one place; do not introduce a competing ORM over CMS tables |
| Connector implementation | Node.js and TypeScript modules | Shared contract with separate adapters for each platform or data source |
| Durable asynchronous work | BullMQ with a supported Redis deployment | Common queue design across both CMS database profiles; configure persistence, recovery and idempotency |
| Worker hosting | Persistent Node workers on Render or equivalent infrastructure | Media transfer, import, reconciliation, publication and retries |
| Media | Cloudflare R2 or another supported object store | Appropriate upload provider, separate public/private delivery rules and explicit asset ownership |
| Product hosting | Vercel for the portal; Render/container hosting for CMS and workers | Client websites continue using their existing hosting |
| Search | Search adapter over a defined content contract | Small implementations can use database queries; introduce a dedicated index when relevance/facets/scale require it |
| Email | Resend or another selected transactional service | Deliver invitations and workflow notifications through a configured provider |
| Identity | Central identity provider plus server-enforced organization/site permissions | Integrate separately with portal and editorial admin; validate MFA and applicable SSO licensing |
| Observability | Sentry, structured logs and job metrics | Correlate a content revision with its publication attempts and destination results |
| Delivery discipline | GitHub Actions with database-specific test jobs | Build, validate migrations and run the same product acceptance suite against both engines |

Strapi provides content APIs and integration extension points, but the connector registry, shared client portal, delivery verification and isolation model are product development work. [S3]

BullMQ documents at-least-once delivery: a job can execute again after failures. The proposed worker design must make repeated processing safe and reconcile uncertain destination results. Queue persistence is an operational setting and recovery concern, not a guarantee obtained merely by installing a package. [S8]

## 5. Deployment and tenancy model

### 5.1 Hosted standard edition

Use PostgreSQL as the initial operational default for our hosted service. This reduces the number of production configurations the team operates, while the product still maintains a tested MySQL deployment profile. Customers connect websites without selecting or matching the platform's internal database.

This is an engineering recommendation, not a requirement that customers change their databases.

### 5.2 Dedicated or self-hosted edition

At provisioning time, allow the customer to choose a MySQL-backed or PostgreSQL-backed CMS installation. Customers with existing infrastructure can provide a **new, dedicated database for the CMS** with the required permissions and connectivity.

An agency can operate a fleet containing both engine types. Route organization and site requests to the correct dedicated deployment through the platform portal. One client's database choice does not require another client's choice to change.

### 5.3 Shared application with multiple customers

A shared deployment needs explicit isolation in every access path: UI, API, uploads, preview, search, exports, caches and background jobs. Adding a `tenant_id` field alone is insufficient. Enforce authorization based on the authenticated identity and verify negative access cases.

For an initial agency product, separate customer deployments/databases are the simpler isolation baseline. Shared hosting can be introduced after its access and recovery model is demonstrated. A customer may have multiple sites within its deployment, with separate site-level permissions and publication destinations.

Strapi's multi-tenancy guidance describes one database connection per environment and additional architecture for multi-customer deployments. A different engine per tenant is not a built-in per-request configuration switch. [S9]

### 5.4 Engine selection versus migration

| Operation | Required behaviour |
| --- | --- |
| Create a new installation | Provision the selected engine and apply its tested migrations |
| Add another website | Add a site and integration; no database engine change is required |
| Connect an existing MySQL data source | Create an external connector; do not redirect the CMS's main connection |
| Move a live CMS from MySQL to PostgreSQL | Execute an export, transform, import and validation migration |
| Move a live CMS from PostgreSQL to MySQL | Apply the same controlled migration process in the other direction |
| Operate both engines in the product fleet | Keep independent installations with clear routing and upgrade status |

Changing a connection setting does not move existing records, versions, relationships or media references. Before any engine migration, define a write-freeze or controlled change-capture window, validate the target, perform a cutover and preserve a tested rollback route.

## 6. Website connection modes

### Mode A: Headless content delivery

The platform is the authoritative source for selected website content. The website reads the delivery API and renders the content through its own templates.

**Suitable for:** new websites, custom applications, modern framework sites and static-site builds.

**One-time integration:** register the site, configure authorized server access where needed, map content types to routes/components, implement preview and connect publication events to cache invalidation or rebuilding.

**Example:** a clinic website keeps its existing appointment database but reads services, doctor profiles, articles and SEO fields from the external CMS.

### Mode B: Publish into an existing CMS

The external platform sends approved content to the destination's supported content-management API. The existing site continues rendering content through its current CMS and theme.

**Suitable for:** WordPress and other products with a supported write API.

**One-time integration:** authorize the connector, discover supported content types, map fields and media, choose ownership, then perform a preview/test publication.

WordPress's REST API provides JSON interfaces for posts, pages and other content, and can support external content-management applications. Custom types and metadata may need explicit API exposure and authorization. [S5]

A WordPress connector must define supported editor structures and plugin fields. It must not promise lossless round-tripping of every page builder or plugin's proprietary content format.

### Mode C: External data import or synchronization

The platform reads selected MySQL/PostgreSQL tables, database views or business APIs and maps those records into CMS content or read-only external references.

**Suitable for:** directories, service catalogues, listings and content migration.

**Default:** read-only connection and one-way import/synchronization. Let the source remain authoritative for the fields it owns. Use a connector-specific database account and approved tables/views; the CMS must not migrate or alter the source schema.

Existing application schemas must not be attached as Strapi's own CMS storage. Strapi's database documentation explicitly warns against arbitrary pre-existing schemas. [S2]

### Mode D: Embedded content modules

Provide a script or component for bounded content such as a testimonial widget or a published announcement. This can reduce integration effort, but it controls only the embedded area.

Full-page SEO, server-rendered metadata, routing, schema markup and page layout need an appropriate server/build integration. A widget is not a universal website editor.

### Mode E: Controlled write-back

Enable writes to an external system only when a documented integration contract supports them. Prefer the application's API, which can run its own validation and publishing behaviour. If direct database write-back is genuinely required, scope it to an approved connector and approved operations with transaction boundaries, field ownership and conflict handling.

Never make unrestricted editing of arbitrary production tables the default product behaviour.

## 7. Integration capability matrix

| Destination | Initial connection | Default content direction | What needs explicit support |
| --- | --- | --- | --- |
| Next.js or React website | HTTP API / TypeScript SDK | CMS to website rendering | Templates, preview, cache invalidation and server-rendered metadata |
| PHP or Laravel website | HTTP API or server-side integration module | CMS to website rendering | Route/template mapping and caching |
| WordPress website | Authenticated REST connector; plugin where needed | Platform to selected WordPress records | Custom post types, metadata, media, editor/page-builder formats and SEO plugin fields |
| Static HTML site | Build/export integration or bounded widget | CMS to generated pages or widget | Build pipeline, hosting upload, routing and complete-page SEO |
| Existing headless CMS | Its supported management API | Selected import or publication direction | Model mapping, lifecycle semantics, permissions and provider quotas |
| MySQL data source | Dedicated database connector or an application API | Read-only source to CMS | Approved tables/views, stable IDs, mapping and delete detection |
| PostgreSQL data source | Dedicated database connector or an application API | Read-only source to CMS | Approved schemas/tables/views, stable IDs, mapping and delete detection |
| Hosted website builder | Provider's supported APIs or extensions | Limited to advertised capabilities | Platform restrictions and unsupported fields/layout operations |
| Site with no accessible API and no deploy/plugin access | No editing integration available | Public inspection only, if requested | Owner must provide a legitimate integration route |

This is a **target integration roadmap**, not a claim that all connectors already exist. The launch support matrix must name connector versions and supported operations.

## 8. Source-of-truth and data contract

For each integration, record who owns each content type and, where necessary, each field. “Synchronize everything both ways” is not an adequate specification.

| Data category | Example owner | Proposed rule |
| --- | --- | --- |
| Marketing pages and articles | External CMS | Approved CMS revisions are delivered to configured destinations |
| Service descriptions | CMS or source catalogue, chosen during setup | One owner per field; local overrides must be explicit |
| Appointment availability | Booking system | Read via business API; do not overwrite through editorial publishing |
| Product inventory and order status | Commerce system | Remain authoritative in commerce operations |
| Existing WordPress article | Chosen during import/onboarding | Either WordPress remains authoritative or ownership transfers to the external platform |
| Publication URL and destination ID | Destination connector | Capture returned identifiers and reconcile against the originating record |

Every synchronized record should carry a stable platform ID, source/destination identifier, organization, site, locale, content type, schema version, revision and mapping version. Store the last acknowledged destination revision separately from the current draft.

Preserve integer precision, decimal meaning, timezone interpretation and Unicode text in API contracts. Use documented serialization rules instead of exposing native database row types directly. Explicitly distinguish missing fields, null values and empty values.

For two-way integrations, define a conflict condition and a resolution path. Do not let a connector overwrite a newer destination edit silently. Track event origin so a write does not bounce indefinitely between systems.

## 9. Connector contract and onboarding

### 9.1 Required connector capabilities

Each connector advertises a capability set rather than pretending every destination supports everything:

- Connection test and credential validation.
- Schema/content-type discovery where the destination permits it.
- Supported read, create, update, archive, delete, preview and publish operations.
- Supported locales, relationships, media types and field transformations.
- Rate limits, timeouts, retry policy and maximum payload sizes.
- Authentication method, required permissions and secret rotation.
- Mapping version, connector version and destination compatibility.
- External ID lookup, reconciliation and duplicate detection.
- Health, last successful operation and actionable failure messages.

Unsupported operations should be disabled in the interface with a clear explanation. A “connected” badge must not imply that every publishing feature works.

### 9.2 Suggested setup flow

1. Create or select the client organization and site.
2. Select a connection mode: API delivery, existing CMS, external database or embedded module.
3. Establish authorized access through the appropriate account, credential or installed plugin.
4. Test access and discover capabilities.
5. Map content types, fields, locales, media and routes.
6. Set ownership and synchronization direction.
7. Preview a sample record and inspect the proposed changes.
8. Run a test publication or import in the intended test environment.
9. Enable production operations for the validated capabilities.
10. Display connection health, publication status and recovery actions.

The site setup screen should not ask ordinary users to select the CMS engine. That choice belongs to installation/provisioning settings. An external database connector may separately ask for its source engine.

### 9.3 Credentials and execution boundary

Keep secrets in a managed secret store and pass only secret references through job metadata. Use separate delivery, preview and management authorization. Apply organization/site scope on the server; neither a URL parameter nor an origin allowlist establishes access permission.

Database connectors need secure network reachability without requiring the customer to expose a production database publicly. Use the hosting environment's approved private-network or connector-agent approach. Restrict outbound targets and redirects so a user-supplied connection URL cannot reach unrelated internal services. Avoid credentials, unrestricted query results and personal records in logs.

Strapi's Content API token permissions provide a starting point for machine access. They do not by themselves establish record-level tenant isolation for a shared product; that policy remains our responsibility. [S6]

## 10. Reliable publishing

### 10.1 Publication states

Track content state and per-destination delivery state separately.

| State | What it means |
| --- | --- |
| Draft | Work exists in the platform but is not approved for delivery |
| Approved | A specific revision is authorized for the selected destination |
| Queued | A durable publication request exists |
| Sending | A worker is attempting the authorized operation |
| Accepted | The destination acknowledged the content operation |
| Awaiting visibility | A build, cache update, approval or destination process remains |
| Verified live | The connector has evidence that the expected revision is visible at the intended destination |
| Verification unavailable | The destination does not expose enough evidence to confirm visibility; show the limit explicitly |
| Failed / action required | A delivery or validation failure requires retry or review |
| Withdrawn | Removal or unpublishing was requested; track its destination completion separately |

```mermaid
flowchart TD
    A["Approved revision"] --> B["Durable publication job"]
    B --> C["Destination accepts update"]
    C --> D["Render, rebuild or refresh cache"]
    D --> E{"Expected revision visible?"}
    E -->|"Yes"| F["Verified live"]
    E -->|"No or uncertain"| G["Retry, reconcile or request review"]
    G --> C
```

### 10.2 Failure and recovery requirements

- Commit a publication intent/outbox record with the approved revision, then dispatch it to the queue. Reconcile undispatched intents after queue outages.
- Give every logical operation an idempotency identity scoped to organization, site, destination, content and revision.
- Maintain a publication sequence/generation for each content item and destination. Reject superseded jobs and recheck the latest authorized desired state before every external write. Serialize conflicting operations and use destination revision conditions or fencing where supported.
- Withdrawal invalidates pending publication attempts. Reconcile any write already in flight before confirming withdrawal, and ignore stale callbacks that refer to an older generation. An old retried job must not restore withdrawn content or overwrite a newer revision.
- Use destination-supported conditional updates or revision checks where available; otherwise perform documented reconciliation before repeating uncertain writes.
- Retry transient failures with limits and backoff. Keep permanent validation/permission failures visible for review.
- Preserve per-destination outcomes. A release that succeeds on one site and fails on another must show partial delivery.
- Model deletion, unpublishing and privacy changes as first-class operations with cache and index invalidation.
- Confirm withdrawal before reporting success. Restricted or withdrawn content must not be served indefinitely from a stale fallback.
- Make rollback a new delivery of a selected valid revision. It does not undo unrelated external transactions.

Strapi webhooks can signal content lifecycle events to external systems, providing a useful integration trigger. The durable delivery and reconciliation design above is an additional product requirement. [S4]

For Next.js destinations, a server endpoint can invalidate the relevant route cache. The documented Route Handler behaviour of `revalidatePath` marks content for revalidation on a subsequent visit, so an acknowledgement of cache invalidation is not proof of a fresh visible page. [S7]

## 11. Database portability requirements

Both database profiles must deliver the same supported CMS behaviour. Engine-specific details belong behind tested persistence and search interfaces.

| Area | Required engineering treatment |
| --- | --- |
| Schema migrations | Maintain supported upgrade paths and validate on both engines; review generated operations before release |
| Identifiers | Expose stable application IDs rather than depending on a database's numeric sequence behaviour |
| JSON content | Store and validate a common content contract; isolate database-specific filtering and indexing |
| Case sensitivity and Unicode | Define slug, email and identifier normalization explicitly; test accents and relevant Indian-language content |
| Timestamps | Store unambiguous instants and retain editorial timezone intent for schedules; test timezone boundaries |
| Precision | Preserve exact decimal and large-number values through exports and APIs |
| Relations and deletion | Define referential behaviour and verify imports, archives and deletes across both profiles |
| Search | Define the minimum search contract; do not expose engine-specific ranking as a guaranteed product capability |
| Concurrency | Test competing edits, publication approvals, job claiming and retried operations |
| Transactions | Keep guarantees local to the owning store; external APIs/queues need outbox and reconciliation patterns |
| Performance | Exercise representative content depth, media counts and connection concurrency on both profiles |
| Export/import | Preserve references, revisions, locale links, media ownership and external mappings |
| Recovery | Restore the full deployment, including object storage and required secret references; verify a usable application |

If a premium capability depends on one engine's extension, label that dependency or provide a portable service implementation. Do not silently reduce functionality in the other database profile.

## 12. Content modelling and enterprise features

Use shared starter models for pages, articles, services, profiles, locations, navigation, SEO and media. Add customer-specific fields through a controlled schema workflow.

Strapi's standard Content-type Builder is a development-environment capability. Offering arbitrary per-customer schema changes in a hosted production dashboard needs an additional model registry, validation and deployment workflow; it is not automatically delivered by the default builder. [S10]

Review the applicable product plan before promising built-in content history, advanced review workflows, SSO or audit features. Implementing an alternative remains possible, but requires its own scope and validation. The original feature catalogue must be mapped to: available foundation, configuration, custom development, external integration or commercial feature. [S11]

## 13. Recommended delivery phases

| Phase | Deliverable | Completion evidence |
| --- | --- | --- |
| 1. Content and database foundation | Strapi content core, tested MySQL/PostgreSQL profiles, site registry, access controls, delivery API and minimum publication controls | The same representative website works with either CMS database profile; durable intent, operation ordering, duplicate prevention, withdrawal and visible failures exist before production writes |
| 2. First website integrations | Next.js reference SDK/integration and generic HTTP integration guide | Existing website hosting and operational databases remain independent |
| 3. Existing CMS publishing | WordPress connector for a documented initial set of content types and fields | Authorized publication, updates, media and withdrawal are demonstrated end to end; minimum publication controls and bounded retries are mandatory before production use |
| 4. Operational hardening | Broader visibility verification, failure drills, reconciliation coverage and incident diagnostics | Worker interruption and destination failure do not create silent loss, stale publications or duplicate content |
| 5. External data sources | Read-only MySQL and PostgreSQL connectors with field mapping | Repeatable import, incremental updates, deletion policy and schema-change detection |
| 6. Expanded platform | Further CMS connectors, dedicated deployments, advanced approvals and controlled write-back | Each capability passes its connector-specific acceptance suite |

The initial product should focus on the platforms the first customers actually use. Keep the connector contract extensible so expanding the support matrix does not require redesigning editorial storage.

## 14. Acceptance scenarios

| ID | Scenario | Pass condition |
| --- | --- | --- |
| EXT-01 | Install using MySQL | Create, edit, approve, publish and retrieve a representative page successfully |
| EXT-02 | Install using PostgreSQL | The same scenario and API contract pass without frontend changes |
| EXT-03 | Connect a site with a different database | A MySQL-backed website consumes content from the PostgreSQL-backed platform, and vice versa where the website exposes the required API |
| EXT-04 | Connect a static website | A build receives approved content and publishes the expected output without requiring a website database |
| EXT-05 | Unauthorized site access | A user/token from site A cannot read or mutate protected content, media, previews or jobs for site B |
| EXT-06 | Draft isolation | Public delivery, connector publication and search do not expose unapproved revisions |
| EXT-07 | Repeat a publication request | The destination has one intended record/update, with duplicate attempts reconciled |
| EXT-08 | Crash a worker mid-operation | The system recovers without silently losing intent or blindly duplicating an uncertain destination write |
| EXT-09 | Destination outage | Bounded retries occur, the editor sees the failure and publication remains unverified |
| EXT-10 | Cache/build delay | Accepted delivery is distinguished from verified visibility |
| EXT-11 | Withdraw content | The destination, relevant caches and search indexes stop exposing the withdrawn revision |
| EXT-12 | Source schema changes | The connector detects an incompatible mapping and pauses affected writes/imports with an actionable error |
| EXT-13 | Concurrent destination edit | The connector detects or handles the conflict according to the configured policy |
| EXT-14 | Read-only database source | Import succeeds with read-only credentials and never alters source tables |
| EXT-15 | Import rerun | Stable source IDs prevent duplicate CMS records and preserve media/relationship mappings |
| EXT-16 | Secrets revoked | Unauthorized requests fail; the connection is marked unhealthy without exposing credentials |
| EXT-17 | Engine migration | A representative dataset preserves references, versions, locales and media links after controlled migration |
| EXT-18 | Full restore | Restored CMS data, media and configuration support an actual editorial and delivery workflow |
| EXT-19 | Unsupported destination operation | The UI explains the limitation and does not advertise a false successful publication |
| EXT-20 | Multilingual portability | Unicode text, locale relations, normalized slugs and scheduled timestamps behave consistently across database profiles |
| EXT-21 | Replay an obsolete publication | After publishing A, publishing B and then withdrawing, replaying a delayed A job neither overwrites B nor restores withdrawn content; in-flight writes are reconciled before withdrawal is marked complete |

## 15. Product decisions recorded by this addendum

1. The product is a standalone external CMS and publishing platform.
2. The CMS can be deployed with either MySQL or PostgreSQL.
3. One content deployment uses one selected engine; the product fleet may contain both.
4. A connected website does not have to match the CMS database, framework or hosting.
5. API-based delivery and platform-specific publishing connectors are the primary integration routes.
6. External database connectors are separate from CMS persistence and start read-only.
7. Source ownership is explicit; two-way synchronization is an advanced capability.
8. Publication status is tracked per destination, through visibility verification when supported.
9. Cross-engine compatibility is maintained through tested migrations and shared acceptance criteria.
10. Strapi is the recommended content foundation for the requested storage choice; portal, connector and tenancy capabilities are additional development.
11. Arbitrary existing-schema administration would be a different product direction and should trigger a separate architecture review.
12. No connector, deployment, migration or production access is claimed to have been implemented by this document.

## 16. Source notes

Sources below substantiate product capabilities and documented limitations. The architecture, sequencing and acceptance requirements in this addendum are recommendations for this product, rather than claims that a vendor supplies the complete platform. Documentation was reviewed for this response on 20 December 2026; pin selected releases and recheck their compatibility before implementation.

- **[S1]** [Payload database overview](https://payloadcms.com/docs/database/overview)
- **[S2]** [Strapi database configuration](https://docs.strapi.io/cms/configurations/database)
- **[S3]** [Strapi REST API](https://docs.strapi.io/cms/api/rest)
- **[S4]** [Strapi webhooks](https://docs.strapi.io/cms/backend-customization/webhooks)
- **[S5]** [WordPress REST API Handbook](https://developer.wordpress.org/rest-api/)
- **[S6]** [Strapi API tokens](https://docs.strapi.io/cms/features/api-tokens)
- **[S7]** [Next.js revalidatePath](https://nextjs.org/docs/app/api-reference/functions/revalidatePath)
- **[S8]** [BullMQ overview](https://docs.bullmq.io/)
- **[S9]** [Strapi multi-tenancy guide](https://strapi.io/blog/multi-tenancy-in-strapi-a-comprehensive-guide)
- **[S10]** [Strapi Content-type Builder](https://docs.strapi.io/cms/features/content-type-builder)
- **[S11]** [Strapi Review Workflows and feature-plan navigation](https://docs.strapi.io/cms/features/review-workflows)

