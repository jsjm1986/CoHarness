# Agent Note: CoHarness organization awareness and project collaboration

Status: proposed

English | [中文](2026-12-28-coharness-organization-awareness.zh.md)

## Problem

A team uses CoHarness to develop CoHarness. A member may have spent days solving a problem that another project is about to investigate. Leads need to know what blocks delivery. Newcomers need to find existing capabilities and people familiar with the work. Waiting for weekly reports or plugin publication can cost the team its chance to avoid duplicate work.

Long conversations preserve the reasons behind decisions alongside failed attempts, constraints on one machine and temporary choices. Injecting that material into unrelated sessions costs attention and can turn speculation into rules. Asking members to maintain separate task sheets, knowledge bases and capability lists makes those records go stale.

## Proposal

Deliver awareness and discovery through official Cordis plugins. Organization and project agents share permission-filtered queries with source references and present different views on demand. Plugins consume existing events and update summaries on material changes. People can ask questions directly. An agent doing work can show one relevant suggestion at a useful moment. No project needs a resident model process.

Start with [phase one, Runtime startup protection and plugin failure recovery](../architecture/2026-12-28-runtime-startup-protection.md). This proposal preserves product goals, access principles and later phases. Implementation choices and defaults for each phase remain subject to review.

## Who needs what and when

| Reader | Question | Useful result |
|---|---|---|
| Organization lead | Which projects are waiting on each other, where does expertise rest with one person, and which efforts overlap? | Evidence of deliveries, contributors, dependencies, blockers and missing capabilities, with links to authorized sources |
| Plugin administrator | Is this version reliable, who may use it and whom would an update or suspension affect? | Trace maintainers, verification gaps, grant sources, actual usage, affected work and recovery options from the plugin |
| Project lead | When can the frontend integrate with the backend? | Separate confirmed interface versions, remaining work, owners and dates the other team actually committed to. Show unknown for missing commitments |
| Contributor | Has someone done this, and could we build the missing part together? | Recommend ready, extensible or in-progress capabilities with the overlap, gap and next action |
| Newcomer | How does this project work and where can I start? | Explain goals, key decisions, available plugins, examples, related work and contactable conversations for the person's role |

Offer organization questions, progress, capabilities and contribution queries. Extend [project activity](../../../../packages/client/ui-project-activity/README.md) for projects, use dismissible suggestions in ordinary conversations and keep creation and the market on the plugins page. Avoid permanent header indicators and organization-wide update broadcasts. Support English, Chinese and narrow screens throughout.

## Four kinds of information

| Subject | Minimum useful information | Evidence and limits |
|---|---|---|
| Work | Who is solving which problem, scope, expected delivery, progress and blockers | A real task or stated goal. A request alone establishes intent |
| Outcome | What was delivered, when verified and under which conditions | Files, reviews, runs or acceptance records. Track generation, successful verification and deployment separately |
| Capability | Repeatable function, inputs, outputs, dependencies, version, conditions and availability | Use the standard plugin and its publication state. One successful run supplies one piece of evidence |
| Relationship | Contribution, dependency, reuse, collaboration or potential overlap | Trace confirmed relationships to explicit references or actions. Semantic similarity yields candidates only |

Identify the organization, source space, Runtime, stable session and event identifiers or plugin version where applicable. Keep occurrence time, last observation, audience and evidence status. Coalesce duplicate deliveries and prevent older results from replacing newer state. Distinguish contributors who requested, implemented, verified or maintained the work. Installation does not establish authorship. Avoid ranking members by messages, elapsed time or token usage.

## Obtaining evidence

1. Recognize explicit goals, milestones, blockers, task outcomes, collaborations, drafts and release changes in the source Runtime. Prefer structured events. Long tasks become discoverable once their goal is clear, before publication. Keep uncertainty visible. A conversation title alone cannot establish that work started or finished.
2. Reuse the decided, done, doing and blocked categories of the [project journal](../../implemented/feature/2026-10-21-project-progress-journal.md). It serves humans and uses project-visible activity. Automation, Webhook, [workspace changes and deliveries](../../../../docs/subsystems/deliverables.md) contribute permitted outcomes through their respective owners. Keep unauthorized raw logs out of the journal.
3. Combine [Runtime inventory reports](../../implemented/feature/2026-11-17-admin-cross-space-plugin-inventory.md), authorized development intent and [market indexes](../../../../apps/plugin-market-generator/README.md). Inventory establishes the last observed installation. Distinguish draft, release, local installation, current availability and actual reuse.
4. Gateway reads permitted summaries and references through existing organization, project and node ownership. Original material stays with its source node. Update incrementally and coalesce bursts for one effort. Show last observations and unknowns while offline. Listing avoids waking every Runtime. Confirmed facts remain searchable without AI services.
5. Narrow by permission, project, plugin identity, dependencies and work status before comparing a small candidate set using English and Chinese titles, descriptions and permitted summaries. Ask for one clue when evidence is insufficient. Record sources and content actually used by the model for replay under the existing [session logging rules](../../../../docs/architecture.md).

Existing plugins can keep their metadata. Show only known state when an outcome lacks a record. Add shared events only for confirmed gaps. Start with existing storage and queries, adding missing work summaries and relationships without a second full conversation store.

## Visibility, knowledge and collaboration

Personal Runtimes are independent work environments assigned by the organization. Authorized members share project Runtimes. Let organizations set separate scopes for goals and progress, outcomes, drafts, plugin reuse and proactive suggestions. Projects may narrow them. Work covered by policy can supply minimal summaries automatically. Preserve existing visibility absent a policy. Confirm defaults, retention and sensitive-project exceptions before enablement.

Organizations may retain authorized submissions and releases. Check work summaries, source files, conversation bodies, contact permission and execution permission separately. An organization role alone grants no access to personal conversations. Discovery cannot contact another member's personal Runtime. Offer an authorized owner or project entry when no conversation is accessible. Exclude credentials, approval tokens and raw tool outputs from the discovery index.

Filter for the current reader and the destination conversation's audience before retrieval, model use and display. Recheck before sending, opening sources or executing. On revocation or source deletion invalidate derived records and caches or recompute from remaining evidence. Titles, counts and old summaries must not reveal restricted content. Independently approved releases retain their own publication permissions.

Distinguish source facts, model summaries, possible matches, human-confirmed decisions and formal policy. Summaries cannot corroborate themselves or automatically populate the long-term memory discussed in the [space memory proposal](2026-10-17-space-scoped-agent-memory.md). A concurrency limit for one Windows machine applies only under those conditions. Show sources, dates and scope for conflicts. Only authorized policy owners may turn a decision into a requirement.

| Moment | Suggestion | Attention controls |
|---|---|---|
| Work starts | Compare existing plugins, work in progress and uncovered needs | Use, extend, contact or dismiss. Suppress dismissed suggestions until a material change |
| Work stalls | Show a relevant outcome or contactable project conversation | Show evidence first. Contact retains its existing authorization |
| Delivery completes | Offer “Create plugin from this work” | User choice only. No automatic packaging or publication |
| A related capability ships, fails or is replaced | Notify people still waiting on it or depending on it | Deduplicate per effort and version. Stop alerts for resolved blockers |

Discovery and selection consume no collaboration rounds. Contact follows [thread messaging](../../../../packages/session/thread-messaging/README.md) scope and stable addressing. Explicit user direction can proceed under existing permissions. Proactive invitations require confirmation of the target and message. Prefer read-only side conversations that leave active development undisturbed. A request and reply count as one round, with three by default and the configured policy at exhaustion. Continuation grants no write permission. Respect unavailable targets, unsupported cross-computer contact and offline peers. Organization and project roles cannot repeatedly initiate collaboration on their own.

## Administrative review of quality and business access

Members differ in development experience and business data varies in sensitivity. Administrators decide whether a version is fit for release and which people may use it where. Awareness supplies evidence for both decisions. Administrators retain approval authority. Routine use within a grant follows existing approval policy without a new administrative request each time.

<a id="steward-operations"></a>

## Steward and Admin

Administrators manage the organization primarily in Steward. Reuse the same Gateway service for the conversation and any Admin controls. A new task can start as a narrowly scoped operation with no dedicated page. The agent identifies the target, gathers evidence and verifies the result. Ask only for a missing decision, resolve ambiguity or obtain a required approval. Keep Admin available for detailed inspection and recovery. An official Cordis plugin provides queries, comparisons and advice from the organization agent in the [Steward space](../../../../gateway/docs/admin/README.md#steward). Use the [deployment mechanism for mounting Steward tools](../../../../gateway/src/instances.ts) and retain the [fixed Steward composition](../../../../gateway/src/plugin-management.ts). Verify member submissions only in authorized trial environments. Never install them into Steward. The organization agent needs no separate account, resident model process or additional Host.

[Steward admission](../../../../gateway/src/steward-access.ts) checks active organization administrator status, Steward qualification and computer access per node. Entering one Steward space confers no maintenance rights on another computer. Ordinary management retains [Admin authority checks](../../../../gateway/src/postgres/administrator-authority.ts). Administrators without Steward qualification can still handle permitted actions on existing pages. Emergency suspension and offline repair must work without a model or live Steward space.

The organization agent requests sanitized results within the operator's authority and the conversation's visibility. Gateway checks the originating Runtime, conversation and actual operator. A maintenance process identity alone cannot authorize a person. Start locally. For organization summaries, reuse [administrator node forwarding](../../../../gateway/src/node-service-proxy.ts) on demand and check each target scope. Return only permitted findings, evidence and observation times. Disclose coverage gaps for offline or inaccessible nodes without inferring health or copying details to other conversations. Limit routine queries to dedicated read-only operations and treat submissions and diagnostics as data. Keep the [audited SQL tool](../../../../plugins/dsh-steward-tools/README.md) for separate troubleshooting. The organization agent cannot use it to record approvals or edit configuration.

<a id="plugin-review"></a>

## From submission to administrator decision

1. **Submit.** Creator mode builds one review record from the draft and trial results. Link the submitter, maintainer, plugin identity, exact artifact and dependency digests, requested permissions and scope. Reference the work without exposing its conversation. [Thread messaging](../../../../gateway/src/thread-messages.ts) excludes Steward. Authors see progress, requested corrections and outcomes where they submitted, without contacting maintenance conversations or spending collaboration rounds.
2. **Verify.** Automatically gather evidence on plugin conventions, package sources, compatibility, loading and unloading, cold starts, permissions and business examples. Compare against the last approved version. Identify passing, failing and untested environments, new access, known dependencies and impact. A plugin description cannot establish safety. Use [dedicated verification hosts](../../../../packages/experimental/tool-verify-host/README.md) only for eligible ordinary projects under their existing authorization and live approval requirements. This mechanism cannot establish safe unattended execution of arbitrary drafts.
3. **Decide.** Steward explains risks and presents the decision in the conversation. Admin can open the same record. Administrators may return, reject, limit a team trial or approve publication. A confirmation in the conversation lists the version, discovery and use scopes, installation targets, permissions and restart impact. Leave unselected actions untouched. Low-risk releases, team trials, publication, upgrades and broader access all require explicit administrator decisions. Automated checks, session auto-review and a free-text reply cannot replace the administrator’s recorded confirmation.
4. **Apply.** On submission Gateway rechecks administrator authority, targets, artifact, dependencies and policy revision. Content changes require fresh verification and scope changes require fresh confirmation. Return the recorded decision for duplicates and inspect uncertain outcomes first. Execute authorized actions through [existing management operations](../../../../gateway/src/admin-api.ts) and link the audit trail. Distinguish approval, publication, deployment and activation. Keep an authorized older version when rejecting its successor. Authors can consult the submission after the originating conversation closes.

[Market indexes](../../../../packages/boot/plugin-market/README.md) support discovery and version selection. Approving an index URL permits that source only. Distribution must verify the exact artifact and enforce the same decision on direct installs, cached entries and startup. Filter restricted content by current identity before returning it to clients or models. Project agents recommend applicable versions only to authorized members. Review records, per-plugin usage grants and publication checks belong to later phases.

## Who may use and maintain plugins

Existing [plugin management qualifications](../../../../gateway/src/plugin-access.ts) and [execution identity checks](../../../../gateway/src/execution-identity.ts) address accounts, nodes and projects. Alone they cannot express finance-only access to a particular plugin. Borrow the composition approach from [per-model grants](../../../../gateway/docs/admin/README.md). Begin with existing accounts and project memberships. Obtain departments or job roles from an organization-approved membership source. Without a directory, allow explicit administrator-selected accounts. Avoid inferring roles from conversations or building a second HR system.

| Administrative decision | Evidence from awareness | Control |
|---|---|---|
| Is this version fit for release? | Origin, maintainer, actual verification, failures, dependencies and new privileges compared with the previous version | Approve a specific version. Return incomplete evidence for correction or limit trials of risky versions. Reconfirm added privileges |
| Who may discover, use and see results? | Eligible people, affiliations, project scope, grant origins and actual use | Reuse grants by role or team with time-limited personal exceptions. Hide confidential plugins from unauthorized people by default. Effective use still requires user, project, plugin and underlying data authorization |
| Who can install, maintain and disable it? | Deployments, failing versions, dependent plugins, scheduled tasks and affected spaces | Administrators target repairs, suspension or recovery by impact. Show known effects and observation gaps. Record actor, reason and scope |

For example, engineers develop a financial reconciliation plugin with sanitized samples. An administrator reviews the version and limits it to finance roles and eligible spaces. Development, maintenance, installation or approval alone should confer no ledger access. Other members in the same Runtime cannot see restricted controls, model tools, suggestions or error details. Authorized finance staff may reconcile accounts. Check the recipient audience before delivering results into a conversation with other readers. Technical administrators can inspect sanitized failures and versions. Assess any broader data rights held by existing administrative roles separately. Hiding UI alone cannot establish confidentiality.

Recheck the actual execution principal within a shared Runtime. Installation or authorship cannot authorize another caller. Composed plugins, cross-conversation requests and scheduled tasks cannot borrow qualifications. On transfer, departure, expiry or revocation clear discovery caches and recheck before further execution, sensitive operations and result delivery. Enforce access at the underlying data service and keep shared production credentials out of arbitrary plugin code. Deny confidential capabilities where execution identity or enforceable isolation is missing.

Steward can answer questions about version health, effective grants and their reasons, dependencies and usage impact. Existing plugin details use the same facts. Administrators can look up plugins by person or compare eligible and actual users of a plugin. Installation inventory cannot prove invocation or authorship. Mark effects on scheduled tasks and composed plugins as unknown without explicit references.

Steward summarizes pending reviews and exceptions and offers the next permitted action in the conversation. Coalesce reminders by plugin version and affected scope. Prompt again only for new sensitive privileges, spreading failures, lapsed grants or missing maintainers. Similar capabilities invite comparison. Usage frequency cannot change access automatically. A failure in one Runtime affects availability there. Organization-wide suspension requires a separate administrator decision.

## From work to a reusable plugin

Creator mode offers blank creation and creation from work. Ordinary members can author, try and submit drafts. Production installation, grants, review and publication remain separately controlled. A plugin is the common delivery unit. It can provide one tool or compose other plugins, skills, presets, workflows and scheduled triggers. A report produced with a plugin is a single outcome.

1. Select the outcome from the [conversation menu](../../../../packages/client/ui-workspace/src/client/index.ts) or a [finalized reply](../../../../packages/client/ui-conversation/src/client/contract/slots.ts). Pin the completed turn and retrieve relevant decisions, corrections, tool results and verifiable file versions on demand. Let the user pick among multiple goals. Label missing historical files and never substitute today's bytes as evidence of the original result.
2. In a new Creator conversation prepare the goal, variable inputs, outputs, dependencies, permissions and acceptance examples. The source conversation continues. Turn corrections into tests and environment differences into parameters. Exclude credentials, personal paths, shared links, historical grants and live task activation state.
3. Have a trusted plugin register temporary capabilities in the [current agent scope](../../../../packages/core/scope/README.md) and confine UI to that conversation. Trials leave shared presets and production configuration untouched. Managed logic can use [PTC execution](../../../../packages/ptc-runtime/ptc-runtime-node/README.md) on demand, with the same execution model for trials and releases. Scope and a plain subprocess each provide insufficient isolation for arbitrary code. Verify file, network, dependency, execution and resource restrictions. Refuse execution or use a dedicated environment if enforcement is missing. Verify native extensions separately under the [plugin security plan](../../../../engineering/PLUGIN_SECURITY_PLAN.md) and preserve [dynamic loading restrictions on models](../../implemented/simplification/2026-09-22-retire-dynamic-cordis-model-tools.md).
4. Reproduce an authorized example in a clean context, then vary the input to expose project-specific assumptions. Simulate actual sends, devices, schedules and production writes by default. Distinguish workflow rehearsal, actual plugin execution and unverified behavior. Remove temporary capabilities on trial stop or agent disposal, retaining the draft and verification evidence.
5. Distribute within the scope of the [administrator decision](#plugin-review). Revalidate upgrades and recommend authorized alternatives to retired versions.

## Building CoHarness with CoHarness

A member addresses phone contention between scheduled tasks in a personal Runtime. Organization policy permits sharing the goal and owner. Another member planning a browser queue sees the related work and a note that browsers remain untested. They can consult through a shared project without entering the first member's personal conversation. They package acquisition, queuing, handoff and abnormal exit handling as a plugin. The test report records an outcome. The verified resource coordination plugin supplies a reusable capability.

Publication sends the waiting member one notification. A newcomer building printer support finds the plugin with evidence for phones and browsers, and sees that printers still need testing. The project lead sees the integration dependency. The organization lead sees two needs served by one capability. The authorized release remains discoverable while the author's Runtime is offline.

## Delivery phases

| Phase | Independently verifiable result |
|---|---|
| 1. Startup protection and recovery | Protect managed Runtimes and show the same recovery evidence in Admin and Steward. Limit the organization agent to read-only diagnostics |
| 2. Work and capability discovery | Determine visibility before finding permitted work in progress, outcomes and plugins with distinct sources, versions, freshness and unknowns |
| 3. Organization and project agents | Extend read-only maintenance queries to progress, contributions and onboarding with evidence scoped by role and permissions |
| 4. Proactive discovery and collaboration | Find complementary work and capabilities at task start or blockage, then use existing messaging with confirmation |
| 5. Creation and trials from conversations | A member without management permission can package, try and independently verify work without interrupting others |
| 6. Organization market and reuse | Submit, review, publish and authorize by scope. Track usage, failures and successors. Verify full access enforcement before releasing confidential capabilities |

## Alternatives considered

**Continuously read all conversations into organization memory.** Cost grows with history, as do the risks of disclosing restricted material and misusing temporary conclusions.

**Index published plugins alone.** This avoids maintaining work in progress but misses the opportunity to prevent duplicate work before it begins.

**Separate markets for workflows, skills and capabilities.** One composition would require multiple versions, permission models and publication paths. Existing plugins can carry such compositions.

## Acceptance criteria

- Reproduce the scenario with two projects, two personal Runtimes and an inaccessible conversation. Compare results for an organization lead, project member and newcomer. Requery after revocation and check for disclosure and stale suggestions.
- An ordinary member submits an exact version without gaining installation management or Steward access. Passing every check still leaves the decision to an administrator. Cover resubmission, artifact substitution, concurrent reviewers, revoked authority during review and publication without installation. Complete review in Admin with the Steward plugin disabled.
- In one project exercise discovery, execution and delivery as finance staff, another member and a maintainer with maintenance duties alone. Check that dependent calls, background tasks, transfers and restoring previous versions cannot bypass current authorization. Administrators can explain effective grants and failure impact without accessing ledger contents.
- With models disabled, nodes offline, duplicate or reordered events and renamed conversations, authorized facts remain traceable. Mark unknowns explicitly. Suggestions never initiate collaboration or execution automatically.
- Follow one effort through development, delivery, draft, release, actual reuse and retirement. Check source references, versions and triggers. Suggestions can be inspected and dismissed on phone and desktop in English and Chinese.
- Members need no separate daily report. Measure first useful recommendation, false matches, duplicate interruptions, actual reuse, query latency and model cost to tune recommendation timing.

## Risks

Sparse reporting misses unrecorded work. Excessive reporting exposes information or creates noise. Show coverage and last update, and support correction and withdrawal. Validate reuse across a few projects before investing in dedicated search infrastructure.
